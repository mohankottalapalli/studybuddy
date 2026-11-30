const createClient = window.supabase?.createClient;
if (typeof createClient !== "function") {
  window.dispatchEvent(new Event("studybuddy:supabase-error"));
  throw new Error("Supabase JavaScript SDK could not be loaded.");
}
const config = window.STUDYBUDDY_SUPABASE_CONFIG;
if (!config?.url || !config?.publishableKey) {
  window.dispatchEvent(new Event("studybuddy:supabase-error"));
  throw new Error("StudyBuddy Supabase URL and publishable key are missing.");
}

const client = createClient(config.url, config.publishableKey, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
});
const fileBucket = "studybuddy-files";
const liveAppUrl = "https://studybuddy-mohan-kottalapalli.vercel.app/";
const cache = new Map();
let saveQueue = Promise.resolve();

function authRedirectUrl() {
  const localHosts = ["localhost", "127.0.0.1", "::1", "[::1]"];
  if (localHosts.includes(window.location.hostname) || window.location.protocol === "file:") {
    return liveAppUrl;
  }
  return window.location.origin + window.location.pathname;
}

function unwrap(result) {
  if (result.error) throw result.error;
  return result.data;
}

function sameObject(a, b) {
  if (!a || !b) return a === b;
  const aKeys = Object.keys(a).sort(), bKeys = Object.keys(b).sort();
  return aKeys.length === bKeys.length && aKeys.every((key, index) =>
    key === bKeys[index] && JSON.stringify(a[key]) === JSON.stringify(b[key])
  );
}

function nameFor(user) {
  return user.user_metadata?.name?.trim()
    || user.user_metadata?.full_name?.trim()
    || user.email?.split("@")[0]
    || "Student";
}

function subscribeAuth(callback) {
  const { data: { subscription } } = client.auth.onAuthStateChange((event, session) => {
    queueMicrotask(() => callback(session?.user || null, event));
  });
  return () => subscription.unsubscribe();
}

async function signUp(name, email, password) {
  const { data, error } = await client.auth.signUp({
    email: email.trim(),
    password,
    options: {
      data: { name: name.trim() },
      emailRedirectTo: authRedirectUrl()
    }
  });
  if (error) throw error;
  return { user: data.user, needsEmailConfirmation: !data.session };
}

async function signIn(email, password) {
  const { data, error } = await client.auth.signInWithPassword({
    email: email.trim(),
    password
  });
  if (error) throw error;
  return data.user;
}

async function signInWithGoogle() {
  const { error } = await client.auth.signInWithOAuth({
    provider: "google",
    options: { redirectTo: authRedirectUrl() }
  });
  if (error) throw error;
}

async function resetPassword(email) {
  const { error } = await client.auth.resetPasswordForEmail(email.trim(), {
    redirectTo: authRedirectUrl()
  });
  if (error) throw error;
}

async function updatePassword(password) {
  const { error } = await client.auth.updateUser({ password });
  if (error) throw error;
}

async function signOut() {
  const { error } = await client.auth.signOut();
  if (error) throw error;
}

async function updateDisplayName(_user, name) {
  const { error } = await client.auth.updateUser({ data: { name: name.trim() } });
  if (error) throw error;
}

async function loadWorkspace(user) {
  const uid = user.id;
  let profileResult = await client.from("profiles")
    .select("id,name,email,created_ms").eq("id", uid).maybeSingle();
  if (profileResult.error) throw profileResult.error;

  if (!profileResult.data) {
    unwrap(await client.from("profiles").upsert({
      id: uid, name: nameFor(user), email: user.email || ""
    }, { onConflict: "id", ignoreDuplicates: true }));
    profileResult = await client.from("profiles")
      .select("id,name,email,created_ms").eq("id", uid).maybeSingle();
    if (profileResult.error) throw profileResult.error;
  }

  const [tasksResult, sessionsResult, activityResult, settingsResult] = await Promise.all([
    client.from("tasks").select("user_id,id,title,subject,due,priority,status,description,created_ms").eq("user_id", uid),
    client.from("study_sessions").select("user_id,id,title,subject,session_date,start_time,end_time,done").eq("user_id", uid),
    client.from("activity").select("user_id,id,message,time_ms").eq("user_id", uid).order("time_ms", { ascending: false }),
    client.from("user_settings").select("user_id,theme,week_start").eq("user_id", uid).maybeSingle()
  ]);
  const taskRows = unwrap(tasksResult) || [];
  const sessionRows = unwrap(sessionsResult) || [];
  const activityRows = unwrap(activityResult) || [];
  const settingsRow = unwrap(settingsResult);

  const tasks = new Map(taskRows.map(row => [row.id, row]));
  const sessions = new Map(sessionRows.map(row => [row.id, row]));
  const activities = new Map(activityRows.map(row => [row.id, row]));
  const settings = settingsRow
    ? { theme: settingsRow.theme, weekStart: settingsRow.week_start }
    : { theme: "light", weekStart: "Monday" };
  const workspace = {
    profile: {
      name: profileResult.data?.name || nameFor(user),
      email: profileResult.data?.email || user.email || ""
    },
    tasks: taskRows.map(({ user_id, created_ms, ...row }) => ({ ...row, created: created_ms })),
    sessions: sessionRows
      .sort((a, b) => a.start_time.localeCompare(b.start_time))
      .map(({ user_id, session_date, start_time, end_time, ...row }) => ({
        ...row, date: session_date, start: start_time, end: end_time
      })),
    activity: activityRows.slice(0, 8).map(({ user_id, time_ms, ...row }) => ({ ...row, time: time_ms })),
    settings
  };

  cache.set(uid, {
    profile: profileResult.data || {
      id: uid, name: workspace.profile.name, email: workspace.profile.email, created_ms: Date.now()
    },
    settings: settingsRow,
    tasks,
    sessions,
    activity: new Map(activityRows.slice(0, 8).map(row => [row.id, row]))
  });
  return workspace;
}

function planCollection(uid, items, previous, toRow) {
  const next = new Map();
  const upserts = [];
  for (const item of items) {
    const id = String(item.id || "");
    if (!id || id.includes("/")) throw new Error("Invalid study data document ID.");
    const row = toRow(item, uid);
    if (!previous.has(id) || !sameObject(previous.get(id), row)) upserts.push(row);
    next.set(id, row);
  }
  const deletes = [...previous.keys()].filter(id => !next.has(id));
  return { next, upserts, deletes };
}

async function writePlan(table, uid, plan) {
  if (plan.upserts.length) {
    unwrap(await client.from(table).upsert(plan.upserts, { onConflict: "user_id,id" }));
  }
  if (plan.deletes.length) {
    unwrap(await client.from(table).delete().eq("user_id", uid).in("id", plan.deletes));
  }
}

function saveWorkspace(user, workspace) {
  const snapshot = JSON.parse(JSON.stringify(workspace));
  const uid = user.id;
  const write = async () => {
    const previous = cache.get(uid);
    if (!previous) throw new Error("Sign in again before saving your study data.");

    const profile = {
      id: uid,
      name: (snapshot.profile.name || nameFor(user)).trim().slice(0, 60),
      email: user.email || snapshot.profile.email || "",
      created_ms: previous.profile.created_ms
    };
    const settings = {
      user_id: uid,
      theme: snapshot.settings.theme === "dark" ? "dark" : "light",
      week_start: snapshot.settings.weekStart === "Sunday" ? "Sunday" : "Monday"
    };
    const taskPlan = planCollection(uid, snapshot.tasks, previous.tasks, (item, userId) => ({
      user_id: userId, id: String(item.id), title: item.title, subject: item.subject || "",
      due: item.due || "", priority: item.priority, status: item.status,
      description: item.description || "", created_ms: Number(item.created) || Date.now()
    }));
    const sessionPlan = planCollection(uid, snapshot.sessions, previous.sessions, (item, userId) => ({
      user_id: userId, id: String(item.id), title: item.title, subject: item.subject || "",
      session_date: item.date, start_time: item.start, end_time: item.end, done: !!item.done
    }));
    const activityPlan = planCollection(uid, snapshot.activity, previous.activity, (item, userId) => ({
      user_id: userId, id: String(item.id), message: item.message, time_ms: Number(item.time)
    }));

    const operations = [
      writePlan("tasks", uid, taskPlan),
      writePlan("study_sessions", uid, sessionPlan),
      writePlan("activity", uid, activityPlan)
    ];
    if (!sameObject(previous.profile, profile)) {
      operations.push(client.from("profiles").upsert(profile, { onConflict: "id" }).then(unwrap));
    }
    if (!sameObject(previous.settings, settings)) {
      operations.push(client.from("user_settings").upsert(settings, { onConflict: "user_id" }).then(unwrap));
    }
    await Promise.all(operations);
    cache.set(uid, {
      profile, settings,
      tasks: taskPlan.next,
      sessions: sessionPlan.next,
      activity: activityPlan.next
    });
  };

  saveQueue = saveQueue.catch(() => {}).then(write);
  return saveQueue;
}

async function uploadFile(file, folder = "attachments") {
  const { data: { user }, error: userError } = await client.auth.getUser();
  if (userError) throw userError;
  if (!user || !file) throw new Error("Sign in and choose a file before uploading.");
  if (file.size > 5 * 1024 * 1024) throw new Error("Files must be 5 MB or smaller.");
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-100) || "file";
  const path = user.id + "/" + folder.replace(/[^a-zA-Z0-9_-]/g, "_") + "/" +
    crypto.randomUUID() + "-" + safeName;
  const { data, error } = await client.storage.from(fileBucket).upload(path, file, {
    upsert: false, contentType: file.type || "application/octet-stream"
  });
  if (error) throw error;
  return data.path;
}

async function getFileUrl(path, expiresIn = 300) {
  const { data, error } = await client.storage.from(fileBucket).createSignedUrl(path, expiresIn);
  if (error) throw error;
  return data.signedUrl;
}

window.studyBuddyBackend = {
  onAuthStateChanged: subscribeAuth,
  signUp,
  signIn,
  signInWithGoogle,
  resetPassword,
  updatePassword,
  signOut,
  updateDisplayName,
  loadWorkspace,
  saveWorkspace,
  uploadFile,
  getFileUrl
};

window.dispatchEvent(new Event("studybuddy:supabase-ready"));
