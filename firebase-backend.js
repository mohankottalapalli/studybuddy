import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  createUserWithEmailAndPassword,
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  browserLocalPersistence,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  setPersistence,
  updateProfile
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import {
  collection,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  runTransaction,
  writeBatch
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";

const app = initializeApp(window.STUDYBUDDY_FIREBASE_CONFIG);
const auth = getAuth(app);
await setPersistence(auth, browserLocalPersistence);
const db = getFirestore(app);
const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

const cache = new Map();
let saveQueue = Promise.resolve();
const emptySettings = () => ({ uid: "", theme: "light", weekStart: "Monday" });
const accountName = user => user.displayName?.trim() || user.email?.split("@")[0] || "Student";
const sameObject = (a, b) => {
  if (!a || !b) return a === b;
  const aKeys = Object.keys(a).sort(), bKeys = Object.keys(b).sort();
  return aKeys.length === bKeys.length && aKeys.every((key, i) => key === bKeys[i] && JSON.stringify(a[key]) === JSON.stringify(b[key]));
};
const withoutUid = value => {
  const { uid, ...fields } = value;
  return fields;
};

async function loadWorkspace(user) {
  const uid = user.uid;
  const userRef = doc(db, "users", uid);
  let profile;
  await runTransaction(db, async transaction => {
    const userSnap = await transaction.get(userRef);
    if (userSnap.exists()) profile = userSnap.data();
    else {
      profile = { uid, name: accountName(user), email: user.email || "", created: Date.now() };
      transaction.set(userRef, profile);
    }
  });

  const settingsRef = doc(db, "users", uid, "settings", "main");
  const [settingsSnap, taskSnap, sessionSnap, activitySnap] = await Promise.all([
    getDoc(settingsRef),
    getDocs(collection(db, "users", uid, "tasks")),
    getDocs(collection(db, "users", uid, "sessions")),
    getDocs(collection(db, "users", uid, "activity"))
  ]);

  const settingsDoc = settingsSnap.exists() ? settingsSnap.data() : null;
  const settings = settingsDoc ? withoutUid(settingsDoc) : { theme: "light", weekStart: "Monday" };
  const documents = snapshot => new Map(snapshot.docs.map(item => [item.id, { ...item.data(), id: item.id }]));
  const tasks = documents(taskSnap), sessions = documents(sessionSnap), activities = documents(activitySnap);
  const workspace = {
    profile: { name: user.displayName?.trim() || profile.name || accountName(user), email: profile.email || user.email || "" },
    tasks: [...tasks.values()],
    sessions: [...sessions.values()].sort((a, b) => a.start.localeCompare(b.start)),
    activity: [...activities.values()].sort((a, b) => b.time - a.time).slice(0, 8),
    settings
  };

  cache.set(uid, {
    profile,
    settings: settingsDoc,
    tasks,
    sessions,
    activity: new Map(workspace.activity.map(item => [item.id, { ...item, uid }]))
  });
  return workspace;
}

function planCollection(uid, name, items, previous) {
  const next = new Map();
  const actions = [];
  for (const item of items) {
    const id = String(item.id || "");
    if (!id || id.includes("/")) throw new Error(`Invalid ${name} document ID.`);
    const payload = { ...item, id, uid };
    const old = previous.get(id);
    if (!old || !sameObject(old, payload)) {
      actions.push({ type: "set", ref: doc(db, "users", uid, name, id), data: payload });
    }
    next.set(id, payload);
  }
  for (const id of previous.keys()) {
    if (!next.has(id)) actions.push({ type: "delete", ref: doc(db, "users", uid, name, id) });
  }
  return { next, actions };
}

async function commitActions(actions) {
  for (let start = 0; start < actions.length; start += 450) {
    const batch = writeBatch(db);
    for (const action of actions.slice(start, start + 450)) {
      if (action.type === "set") batch.set(action.ref, action.data);
      else batch.delete(action.ref);
    }
    await batch.commit();
  }
}

function saveWorkspace(user, workspace) {
  const snapshot = JSON.parse(JSON.stringify(workspace));
  const uid = user.uid;
  const write = async () => {
    const previous = cache.get(uid);
    if (!previous) throw new Error("Sign in again before saving your study data.");

    const profile = {
      uid,
      name: (snapshot.profile.name || accountName(user)).trim().slice(0, 60),
      email: user.email || snapshot.profile.email || "",
      created: previous.profile.created
    };
    const settings = {
      uid,
      theme: snapshot.settings.theme === "dark" ? "dark" : "light",
      weekStart: snapshot.settings.weekStart === "Sunday" ? "Sunday" : "Monday"
    };
    const taskPlan = planCollection(uid, "tasks", snapshot.tasks, previous.tasks);
    const sessionPlan = planCollection(uid, "sessions", snapshot.sessions, previous.sessions);
    const activityPlan = planCollection(uid, "activity", snapshot.activity, previous.activity);
    const actions = [...taskPlan.actions, ...sessionPlan.actions, ...activityPlan.actions];
    if (!sameObject(previous.profile, profile)) {
      actions.push({ type: "set", ref: doc(db, "users", uid), data: profile });
    }
    if (!sameObject(previous.settings, settings)) {
      actions.push({ type: "set", ref: doc(db, "users", uid, "settings", "main"), data: settings });
    }

    await commitActions(actions);
    cache.set(uid, {
      profile,
      settings,
      tasks: taskPlan.next,
      sessions: sessionPlan.next,
      activity: activityPlan.next
    });
  };

  saveQueue = saveQueue.catch(() => {}).then(write);
  return saveQueue;
}

async function signUp(name, email, password) {
  const credential = await createUserWithEmailAndPassword(auth, email.trim(), password);
  await updateProfile(credential.user, { displayName: name.trim() });
  const userRef = doc(db, "users", credential.user.uid);
  await runTransaction(db, async transaction => {
    const userSnap = await transaction.get(userRef);
    if (userSnap.exists()) transaction.update(userRef, { name: name.trim() });
    else transaction.set(userRef, { uid: credential.user.uid, name: name.trim(), email: credential.user.email || email.trim(), created: Date.now() });
  });
  return credential.user;
}

async function signIn(email, password) {
  const credential = await signInWithEmailAndPassword(auth, email.trim(), password);
  return credential.user;
}

async function signInWithGoogle() {
  const credential = await signInWithPopup(auth, googleProvider);
  return credential.user;
}

window.studyBuddyFirebase = {
  onAuthStateChanged: callback => onAuthStateChanged(auth, callback),
  signUp,
  signIn,
  signInWithGoogle,
  resetPassword: email => sendPasswordResetEmail(auth, email.trim()),
  signOut: () => signOut(auth),
  updateDisplayName: (user, name) => updateProfile(user, { displayName: name.trim() }),
  loadWorkspace,
  saveWorkspace
};

window.dispatchEvent(new Event("studybuddy:firebase-ready"));
