
import { useEffect, useMemo, useState, useRef } from "react";
import { db, auth, googleProvider } from './firebase.js';
import { collection, addDoc, query, where, getDocs, doc, setDoc, onSnapshot } from 'firebase/firestore';
import { signInWithPopup, signOut, onAuthStateChanged } from 'firebase/auth';
import pkg from '../package.json';

/**
 * Office Attendance Tracker (React + Vite)
 * - LocalStorage persistence
 * - Quarterly counter (default target = 24)
 * - Click a date to mark In Office / Not in Office / Clear
 * - Month navigation: Prev / Next / Today
 * - CSV export for the current quarter
 * - Pace indicator (ahead/behind based on business days)
 */

/* ----------------- Company Holidays ----------------- */
// 2026 Company Holidays
const COMPANY_HOLIDAYS_2026 = {
  '2026-01-19': 'Martin Luther King Jr. Day',
  '2026-05-25': 'Memorial Day',
  '2026-06-19': 'Juneteenth',
  '2026-07-03': 'Independence Day (observed)',
  '2026-09-07': 'Labor Day',
  '2026-11-26': 'Thanksgiving Day',
  '2026-12-25': 'Christmas Day',
};

// 2026 Early Dismissal Days (2 p.m. local time)
const EARLY_DISMISSAL_2026 = {
  '2026-01-16': 'Early Dismissal - 2 p.m.',
  '2026-05-22': 'Early Dismissal - 2 p.m.',
  '2026-06-18': 'Early Dismissal - 2 p.m.',
  '2026-07-02': 'Early Dismissal - 2 p.m.',
  '2026-09-04': 'Early Dismissal - 2 p.m.',
  '2026-11-25': 'Early Dismissal - 2 p.m.',
};

/* ----------------- Date helpers ----------------- */
function toISO(date) {
  // Normalize to local midnight to avoid TZ shifts
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  return d.toISOString().slice(0, 10);
}
function isHoliday(date) {
  const iso = toISO(date);
  return iso in COMPANY_HOLIDAYS_2026;
}
function getHolidayName(date) {
  const iso = toISO(date);
  return COMPANY_HOLIDAYS_2026[iso] || null;
}
function isEarlyDismissal(date) {
  const iso = toISO(date);
  return iso in EARLY_DISMISSAL_2026;
}
function getEarlyDismissalText(date) {
  const iso = toISO(date);
  return EARLY_DISMISSAL_2026[iso] || null;
}
function startOfMonth(date) {
  return new Date(date.getFullYear(), date.getMonth(), 1);
}
function endOfMonth(date) {
  return new Date(date.getFullYear(), date.getMonth() + 1, 0);
}
function fromISO(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d);
}
function getQuarter(date = new Date()) {
  return Math.floor(date.getMonth() / 3) + 1; // 1..4
}
function getQuarterRange(year, quarter) {
  const startMonth = (quarter - 1) * 3;
  const start = new Date(year, startMonth, 1);
  const end = new Date(year, startMonth + 3, 0);
  return { start, end };
}
function isSameDay(a, b) {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}
function isBusinessDay(d) {
  const day = d.getDay(); // 0=Sun..6=Sat
  if (day < 1 || day > 5) return false; // Not Mon-Fri
  return !isHoliday(d); // Exclude holidays
}
function businessDaysBetweenInclusive(start, end) {
  // Count Mon-Fri inclusive between start and end
  let count = 0;
  const s = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const e = new Date(end.getFullYear(), end.getMonth(), end.getDate());
  if (e < s) return 0;
  for (let d = s; d <= e; d.setDate(d.getDate() + 1)) {
    if (isBusinessDay(d)) count++;
  }
  return count;
}

/* ----------------- Storage ----------------- */
const STORAGE_KEY = "officeTracker_v1";
function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw)
      return {
        days: {}, // Record<string, { dateISO, status: 'in'|'out'|undefined, notes?: string }>
        targetPerQuarter: 24,
      };
    const parsed = JSON.parse(raw);
    return {
      days: parsed.days || {},
      targetPerQuarter:
        typeof parsed.targetPerQuarter === "number" ? parsed.targetPerQuarter : 24,
    };
  } catch {
    return { days: {}, targetPerQuarter: 24 };
  }
}
function saveState(state) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

/* ----------------- Main Component ----------------- */
export default function App() {
  const [state, setState] = useState(loadState());
  const [viewDate, setViewDate] = useState(new Date()); // month being viewed
  const [selectedISO, setSelectedISO] = useState(toISO(new Date()));
  const [isSubscribed, setIsSubscribed] = useState(false);
  const [user, setUser] = useState(null);
  const isRemoteUpdate = useRef(false);
  const [isCloudSynced, setIsCloudSynced] = useState(false); // Safety lock
  const [isSyncing, setIsSyncing] = useState(false); // Track Firebase sync operations
  const [isLoggingIn, setIsLoggingIn] = useState(false); // Track login operations
  const [syncError, setSyncError] = useState(null); // Track sync errors
  const [loginError, setLoginError] = useState(null); // Track login errors
  const selectedDate = fromISO(selectedISO);

  useEffect(() => {
    saveState(state);

    // If user is logged in, sync to Firestore
    // Only save if we have successfully synced with cloud at least once (prevents overwriting cloud with empty local data on login)
    if (user && isCloudSynced) {
      // If this change came from the cloud (via onSnapshot), don't save it back
      if (isRemoteUpdate.current) {
        isRemoteUpdate.current = false;
        return;
      }

      const saveToCloud = async () => {
        try {
          setIsSyncing(true);
          setSyncError(null);
          // Save user data to 'users/{uid}' document
          await setDoc(doc(db, "users", user.uid), state, { merge: true });
        } catch (error) {
          console.error("Error saving to cloud:", error);
          setSyncError({
            message: "Failed to save data to Firebase",
            details: error.message,
            code: error.code
          });
        } finally {
          setIsSyncing(false);
        }
      };
      saveToCloud();
    }
  }, [state, user, isCloudSynced]);

  useEffect(() => {
    // Check initial subscription status
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.ready.then((reg) => {
        reg.pushManager.getSubscription().then((sub) => setIsSubscribed(!!sub));
      });
    }
  }, []);

  // Listen for Auth changes (Sign In / Sign Out)
  useEffect(() => {
    let unsubscribeSnapshot = () => {};

    const unsubscribeAuth = onAuthStateChanged(auth, (currentUser) => {
      setUser(currentUser);
      if (!currentUser) {
        setIsCloudSynced(false); // Reset sync status on logout
        setIsLoggingIn(false);
      }
      
      // Clean up previous listener if exists
      unsubscribeSnapshot();
      unsubscribeSnapshot = () => {};

      if (currentUser) {
        // Listen for real-time updates from Cloud
        const docRef = doc(db, "users", currentUser.uid);
        unsubscribeSnapshot = onSnapshot(
          docRef,
          (docSnap) => {
            try {
              setIsSyncing(true);
              setSyncError(null);
              if (docSnap.exists()) {
                // Ignore local writes (latency compensation) to prevent loops
                if (docSnap.metadata.hasPendingWrites) return;

                const cloudData = docSnap.data();
                
                // Flag that this update is from remote, so we don't save it back
                isRemoteUpdate.current = true;

                // Merge cloud data into local state
                setState((prev) => ({
                  ...prev,
                  targetPerQuarter: cloudData.targetPerQuarter || prev.targetPerQuarter,
                  days: { ...prev.days, ...cloudData.days }
                }));
              }
              setIsCloudSynced(true); // First sync complete, safe to enable saving
            } finally {
              setIsSyncing(false);
            }
          },
          (error) => {
            console.error("Error listening to cloud updates:", error);
            setIsSyncing(false);
            setSyncError({
              message: "Failed to sync data from Firebase",
              details: getErrorMessage(error),
              code: error.code,
              canRetry: true
            });
          }
        );
      }
    });
    return () => {
      unsubscribeAuth();
      unsubscribeSnapshot();
    };
  }, []);

  const monthStart = startOfMonth(viewDate);
  const monthEnd = endOfMonth(viewDate);

  // Build calendar grid (weeks x days)
  const weeks = useMemo(() => {
    const startWeekDay = monthStart.getDay(); // 0=Sun..6=Sat
    const totalDays = monthEnd.getDate();
    const cells = [];
    for (let i = 0; i < startWeekDay; i++) cells.push(null); // leading blanks
    for (let day = 1; day <= totalDays; day++) {
      cells.push(new Date(viewDate.getFullYear(), viewDate.getMonth(), day));
    }
    while (cells.length % 7 !== 0) cells.push(null); // pad to full weeks
    const rows = [];
    for (let i = 0; i < cells.length; i += 7) rows.push(cells.slice(i, i + 7));
    return rows;
  }, [viewDate, monthStart, monthEnd]);

  // Quarter math for the currently viewed month’s quarter
  const currentQuarter = getQuarter(viewDate);
  const currentYear = viewDate.getFullYear();
  const { start: qStart, end: qEnd } = getQuarterRange(currentYear, currentQuarter);
  const qStartISO = toISO(qStart);
  const qEndISO = toISO(qEnd);

  const inOfficeCount = useMemo(() => {
    return Object.values(state.days).filter(
      (d) => d.status === "in" && d.dateISO >= qStartISO && d.dateISO <= qEndISO
    ).length;
  }, [state.days, qStartISO, qEndISO]);

  // Pace indicator based on today's date within the quarter
  const today = new Date();
  const clampToday =
    today < qStart ? qStart : today > qEnd ? qEnd : today; // clamp into quarter
  const totalBiz = businessDaysBetweenInclusive(qStart, qEnd);
  const elapsedBiz = businessDaysBetweenInclusive(qStart, clampToday);
  const remainingBiz = Math.max(0, totalBiz - elapsedBiz);
  const target = state.targetPerQuarter;
  const expectedByToday = Math.round((target * elapsedBiz) / totalBiz); // linear pace over biz days
  const aheadBehind = inOfficeCount - expectedByToday;
  const neededToHitTarget = Math.max(0, target - inOfficeCount);
  const neededPerBizDay =
    remainingBiz > 0 ? (neededToHitTarget / remainingBiz) : neededToHitTarget;

  // Handlers
  function setStatus(iso, status) {
    const currentStatus = state.days[iso]?.status;
    if (currentStatus && currentStatus !== status) {
      if (!window.confirm("Are you sure you want to update the existing status?")) {
        return;
      }
    }

    setState((prev) => {
      const existing = prev.days[iso] || { dateISO: iso, status: undefined, notes: "" };
      // Use null instead of undefined so Firestore preserves the key (syncs "cleared" state)
      const updated = { ...existing, status: status === undefined ? null : status };
      
      // If clearing, also clear notes to match previous behavior
      if (status === undefined) updated.notes = "";

      const days = { ...prev.days, [iso]: updated };
      return { ...prev, days };
    });
  }
  function addNote(iso, note) {
    setState((prev) => {
      const existing = prev.days[iso] || { dateISO: iso, status: undefined, notes: "" };
      const updated = { ...existing, notes: note };
      return { ...prev, days: { ...prev.days, [iso]: updated } };
    });
  }
  function goPrevMonth() {
    setViewDate((d) => new Date(d.getFullYear(), d.getMonth() - 1, 1));
  }
  function goNextMonth() {
    setViewDate((d) => new Date(d.getFullYear(), d.getMonth() + 1, 1));
  }
  function goToday() {
    const today = new Date();
    setViewDate(new Date(today.getFullYear(), today.getMonth(), 1));
    setSelectedISO(toISO(today));
  }

  async function subscribeToNotifications() {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      alert('Web Push is not supported by this browser.');
      return;
    }

    // iOS Check: The Notification API is often hidden unless added to Home Screen
    if (!('Notification' in window)) {
      alert('Notifications are not available. If you are on an iPhone, tap "Share" -> "Add to Home Screen", then open the app from there to subscribe.');
      return;
    }

    try {
      const swRegistration = await navigator.serviceWorker.register('/sw.js');
      console.log('Service Worker registered:', swRegistration);

      const permission = await window.Notification.requestPermission();
      if (permission !== 'granted') {
        alert('Permission for notifications was denied.');
        return;
      }

      let vapidPublicKey = import.meta.env.VITE_VAPID_PUBLIC_KEY;
      if (!vapidPublicKey) {
        console.error('VITE_VAPID_PUBLIC_KEY is not set. Cannot subscribe.');
        alert('VAPID public key not found. Subscription failed.');
        return;
      }
      console.log('Frontend VAPID Key prefix:', vapidPublicKey.substring(0, 10) + '...');
      // Clean up key and convert to Uint8Array
      vapidPublicKey = vapidPublicKey.replace(/^"|"$/g, '').trim();
      const convertedVapidKey = urlBase64ToUint8Array(vapidPublicKey);
      
      // Unsubscribe existing to ensure we use the latest VAPID key
      const existingSub = await swRegistration.pushManager.getSubscription();
      if (existingSub) {
        await existingSub.unsubscribe();
      }

      const subscription = await swRegistration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: convertedVapidKey,
      });

      console.log('User is subscribed:', subscription);
      setIsSubscribed(true);

      // Save to Firestore (if not exists)
      const subsRef = collection(db, 'subscriptions');
      const q = query(subsRef, where("endpoint", "==", subscription.endpoint));
      const snapshot = await getDocs(q);

      if (snapshot.empty) {
        await addDoc(subsRef, subscription.toJSON());
        console.log('Subscribed & saved to Firestore!');
      }

      alert('You have successfully subscribed to reminder notifications!');
    } catch (error) {
      console.error('Failed to subscribe to notifications:', error);
      alert('Failed to subscribe to notifications. Please check the console for details.');
    }
  }

  async function handleLogin() {
    try {
      setIsLoggingIn(true);
      setLoginError(null);
      await signInWithPopup(auth, googleProvider);
    } catch (error) {
      console.error("Login failed:", error);
      if (error.code === 'auth/popup-closed-by-user') {
        setLoginError(null);
      } else {
        setLoginError({
          message: "Login failed",
          details: getLoginErrorMessage(error),
          code: error.code,
          canRetry: true
        });
      }
    } finally {
      setIsLoggingIn(false);
    }
  }

  function getErrorMessage(error) {
    switch (error.code) {
      case 'permission-denied':
        return 'Permission denied. Please check your Firebase security rules.';
      case 'unavailable':
        return 'Firebase service is temporarily unavailable. Please try again.';
      case 'unauthenticated':
        return 'Authentication required. Please sign in again.';
      case 'failed-precondition':
        return 'Operation failed. Please check your Firebase configuration.';
      default:
        return error.message || 'An error occurred while syncing data.';
    }
  }

  function getLoginErrorMessage(error) {
    switch (error.code) {
      case 'auth/unauthorized-domain':
        return `Domain not authorized. Please add ${window.location.hostname} to Firebase Console -> Authentication -> Settings -> Authorized domains.`;
      case 'auth/operation-not-allowed':
        return 'Google sign-in is not enabled. Please enable it in Firebase Console.';
      case 'auth/invalid-client-id':
        return 'Invalid Firebase configuration. Please check your credentials.';
      default:
        return error.message || 'An error occurred during login.';
    }
  }

  function handleRetrySync() {
    setSyncError(null);
    if (user) {
      setIsCloudSynced(false);
    }
  }

  function handleDismissError(setError) {
    setError(null);
  }

  // UI helpers
  function tileStatus(date) {
    if (!date) return undefined;
    const iso = toISO(date);
    const d = state.days[iso];
    return d?.status; // 'in' | 'out' | undefined
  }

  function Spinner() {
    return (
      <div className="spinner-overlay">
        <div className="spinner-container">
          <div className="spinner"></div>
          <p className="spinner-text">Syncing with Firebase...</p>
        </div>
      </div>
    );
  }

  function ErrorAlert({ error, onDismiss, onRetry }) {
    if (!error) return null;
    return (
      <div className="error-alert">
        <div className="error-content">
          <div className="error-icon">⚠️</div>
          <div className="error-body">
            <p className="error-title">{error.message}</p>
            <p className="error-details">{error.details}</p>
          </div>
          <button className="error-close" onClick={onDismiss}>✕</button>
        </div>
        {error.canRetry && (
          <div className="error-actions">
            <button className="error-retry-btn" onClick={onRetry}>
              Retry
            </button>
          </div>
        )}
      </div>
    );
  }

  function DayTile({ date }) {
    if (!date) return <td className="day blank"></td>;
    const iso = toISO(date);
    const status = tileStatus(date);
    const isToday = isSameDay(date, new Date());
    const isSelected = selectedISO === iso;
    const isHolidayDate = isHoliday(date);
    const holidayName = isHolidayDate ? getHolidayName(date) : null;
    const isEarlyDismissalDate = isEarlyDismissal(date);
    const earlyDismissalText = isEarlyDismissalDate ? getEarlyDismissalText(date) : null;
    return (
      <td
        className={[
          "day",
          status === "in" ? "in" : "",
          status === "out" ? "out" : "",
          status === "pto" ? "pto" : "",
          isToday ? "today" : "",
          isSelected ? "selected" : "",
          isHolidayDate ? "holiday" : "",
          isEarlyDismissalDate ? "early-dismissal" : "",
        ].join(" ")}
        onClick={() => !isHolidayDate && setSelectedISO(iso)}
        style={{ cursor: isHolidayDate ? "not-allowed" : "pointer" }}
        title={state.days[iso]?.notes || (holidayName ? `${holidayName} - Status updates disabled` : "") || (earlyDismissalText ? earlyDismissalText : "")}
      >
        <div className="date">{date.getDate()}</div>
        {isHolidayDate && (
          <>
            <div className="holiday-indicator">🎉</div>
            <div className="holiday-name">{holidayName}</div>
          </>
        )}
        {isEarlyDismissalDate && !isHolidayDate && (
          <>
            <div className="early-dismissal-indicator">⏰</div>
            <div className="early-dismissal-name">{earlyDismissalText}</div>
          </>
        )}
      </td>
    );
  }

  const selectedStatus = state.days[selectedISO]?.status;
  const selectedNotes = state.days[selectedISO]?.notes || "";
  const selectedIsHoliday = isHoliday(selectedDate);
  const selectedHolidayName = selectedIsHoliday ? getHolidayName(selectedDate) : null;

  /* ----------------- CSV Export ----------------- */
  function exportQuarterCSV() {
    // Collect only quarter entries with a set status
    const rows = [["Date", "Status", "Notes"]];
    Object.values(state.days)
      .filter((d) => d.dateISO >= qStartISO && d.dateISO <= qEndISO && d.status)
      .sort((a, b) => (a.dateISO < b.dateISO ? -1 : a.dateISO > b.dateISO ? 1 : 0))
      .forEach((d) => {
        rows.push([d.dateISO, d.status === "in" ? "In Office" : d.status === "pto" ? "PTO" : "Not in Office", (d.notes || "").replace(/\r?\n/g, " ")]);
      });

    const csv = rows
      .map((r) =>
        r
          .map((cell) => {
            const s = String(cell ?? "");
            // Escape quotes and wrap if contains comma
            const escaped = s.replace(/"/g, '""');
            return /[,"\n]/.test(s) ? `"${escaped}"` : escaped;
          })
          .join(",")
      )
      .join("\n");

    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `office_tracker_Q${currentQuarter}_${currentYear}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  return (
    <div className="container">
      {(isSyncing || isLoggingIn) && <Spinner />}
      <ErrorAlert error={syncError} onDismiss={() => handleDismissError(setSyncError)} onRetry={handleRetrySync} />
      <ErrorAlert error={loginError} onDismiss={() => handleDismissError(setLoginError)} onRetry={handleLogin} />
      <header className="topbar">
        <h1>Office Attendance Tracker</h1>
        <div className="actions">
          
          <div className="goal">
            Quarter {currentQuarter} {currentYear} • Target:{" "}
            <input
              type="number"
              min={1}
              max={90}
              value={state.targetPerQuarter}
              onChange={(e) =>
                setState((s) => ({ ...s, targetPerQuarter: Number(e.target.value) }))
              }
            />
            {"  "}
            In Office: <b>{inOfficeCount}</b>
            {"  "}
            <button className="export" onClick={exportQuarterCSV}>Export Quarter CSV</button>
            <button className="notifications" onClick={subscribeToNotifications}>
              {isSubscribed ? 'Subscribed ✅' : 'Subscribe to Reminders'}
            </button>
            
            {/* Auth Buttons */}
            {user ? (
              <div className="user-info">
                <span className="user-email">{user.email}</span>
                <button className="auth-btn" onClick={() => signOut(auth)}>Sign Out</button>
              </div>
            ) : (
              <button className="auth-btn" onClick={handleLogin}>Sign In to Sync</button>
            )}
          </div>
        </div>
      </header>

      {/* Pace indicator */}
      <section className="pace">
        <div>
          <strong>Pace:</strong>{" "}
          {aheadBehind > 0 ? (
            <span className="ahead">
              Ahead by {aheadBehind} {aheadBehind === 1 ? "day" : "days"} ✅
            </span>
          ) : aheadBehind < 0 ? (
            <span className="behind">
              Behind by {Math.abs(aheadBehind)} {Math.abs(aheadBehind) === 1 ? "day" : "days"} ⚠️
            </span>
          ) : (
            <span className="onpace">On pace 🎯</span>
          )}
        </div>
        <div className="pace-detail">
          Remaining business days in quarter: <b>{remainingBiz}</b> • Need <b>{neededToHitTarget}</b> more{" "}
          {neededToHitTarget === 1 ? "day" : "days"} • Avg required per business day:{" "}
          <b>{neededPerBizDay.toFixed(2)}</b>
        </div>
        <div className="pace-note">
          <em>Note:</em> Business days count Mon–Fri excluding company holidays.
        </div>
      </section>

      <section className="calendar-controls">
        <button onClick={goPrevMonth}>◀ Prev</button>
        <div className="month-label">
          {viewDate.toLocaleString(undefined, { month: "long", year: "numeric" })}
        </div>
        <button onClick={goNextMonth}>Next ▶</button>
        <button className="today" onClick={goToday}>
          Today
        </button>
      </section>

      <section className="calendar">
        <table>
          <thead>
            <tr>
              {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((d) => (
                <th key={d}>{d}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {weeks.map((week, i) => (
              <tr key={i}>
                {week.map((date, j) => (
                  <DayTile key={j} date={date} />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="details">
        <h2>Selected Day</h2>
        <div className="selected-row">
          <div>
            <div className="selected-date">
              {selectedDate.toLocaleDateString(undefined, {
                weekday: "short",
                year: "numeric",
                month: "short",
                day: "numeric",
              })}{" "}
              ({selectedISO})
              {selectedIsHoliday && <span className="holiday-badge"> 🎉 {selectedHolidayName}</span>}
            </div>
            {selectedIsHoliday ? (
              <div className="holiday-message">
                Status updates are disabled for company holidays.
              </div>
            ) : (
              <div className="status-row">
                Status:&nbsp;
                <button
                  className={selectedStatus === "in" ? "primary" : ""}
                  onClick={() => setStatus(selectedISO, "in")}
                >
                  In Office
                </button>
                <button
                  className={selectedStatus === "out" ? "warning" : ""}
                  onClick={() => setStatus(selectedISO, "out")}
                >
                  Not in Office
                </button>
                <button
                  className={selectedStatus === "pto" ? "pto-btn" : ""}
                  onClick={() => setStatus(selectedISO, "pto")}
                >
                  PTO
                </button>
                <button onClick={() => setStatus(selectedISO, undefined)}>Clear</button>
              </div>
            )}
          </div>
          <div className="notes">
            <label>
              Notes:
              <textarea
                rows={3}
                placeholder={selectedIsHoliday ? "Notes disabled for holidays" : "Optional (e.g., reason, shift, location)"}
                value={selectedNotes}
                onChange={(e) => addNote(selectedISO, e.target.value)}
                disabled={selectedIsHoliday}
              />
            </label>
          </div>
        </div>
      </section>

      <footer className="footer">
        v{pkg.version}
      </footer>

      {/* Styles */}
      <style>{`
        :root {
          --bg: #0f172a;          /* slate-900 */
          --card: #111827;       /* gray-900 */
          --text: #e5e7eb;       /* gray-200 */
          --muted: #9ca3af;      /* gray-400 */
          --accent: #60a5fa;     /* blue-400 */
          --green: #22c55e;      /* green-500 */
          --red: #ef4444;        /* red-500 */
          --yellow: #f59e0b;     /* amber-500 */
          --purple: #a855f7;     /* purple-500 */
          --border: #1f2937;     /* gray-800 */
        }
        * { box-sizing: border-box; }
        body { margin: 0; background: var(--bg); color: var(--text); font-family: system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif; min-height: 100vh; display: flex; flex-direction: column; }
        .container { max-width: 980px; margin: auto; padding: 16px; width: 100%; }
        .topbar { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
        .actions { display: flex; flex-direction: column; gap: 8px; align-items: flex-end; }
        .notifications { padding: 8px 12px; background: var(--card); color: var(--text); border: 1px solid var(--accent); border-radius: 6px; cursor: pointer; }
        .auth-btn { padding: 8px 12px; background: var(--card); color: var(--text); border: 1px solid var(--muted); border-radius: 6px; cursor: pointer; margin-left: 8px; }
        .user-info { display: flex; align-items: center; gap: 8px; }
        .user-email { font-size: 0.85rem; color: var(--muted); }
        h1 { margin: 0; font-size: 1.5rem; }
        .goal { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
        .goal input { width: 72px; padding: 6px 8px; background: var(--card); color: var(--text); border: 1px solid var(--border); border-radius: 6px; }
        .goal .export { padding: 8px 12px; background: var(--card); color: var(--text); border: 1px solid var(--accent); border-radius: 6px; cursor: pointer; }

        .pace { margin-top: 12px; background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 12px; }
        .ahead { color: #bbf7d0; }           /* green-200 */
        .behind { color: #fecaca; }          /* red-200 */
        .onpace { color: var(--muted); }
        .pace-detail { margin-top: 6px; color: var(--muted); }
        .pace-note { margin-top: 4px; color: var(--muted); font-size: 0.9rem; }

        .calendar-controls { display: flex; align-items: center; gap: 10px; margin: 16px 0; }
        .calendar-controls button { padding: 8px 12px; background: var(--card); color: var(--text); border: 1px solid var(--border); border-radius: 6px; cursor: pointer; }
        .calendar-controls .today { border-color: var(--accent); }
        .month-label { flex: 1; text-align: center; font-weight: 600; }

        .calendar table { width: 100%; border-collapse: collapse; background: var(--card); border: 1px solid var(--border); border-radius: 8px; overflow: hidden; }
        thead th { padding: 10px; border-bottom: 1px solid var(--border); color: var(--muted); font-weight: 600; }
        tbody td.day { height: 72px; border: 1px solid var(--border); position: relative; cursor: pointer; transition: background 0.15s ease; }
        tbody td.day:hover { background: #0b1222; }
        tbody td.day.holiday { opacity: 0.7; }
        tbody td.day.holiday:hover { background: var(--card); }
        tbody td.blank { background: #0b0f1a; border: 1px solid var(--border); }
        .date { position: absolute; top: 6px; right: 8px; font-size: 0.9rem; color: var(--muted); }
        .holiday-indicator { position: absolute; top: 6px; left: 8px; font-size: 1rem; }
        .holiday-name { position: absolute; bottom: 6px; left: 8px; right: 8px; font-size: 0.7rem; color: var(--yellow); text-align: center; line-height: 1.1; font-weight: 500; overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
        .early-dismissal-indicator { position: absolute; top: 6px; left: 8px; font-size: 1rem; }
        .early-dismissal-name { position: absolute; bottom: 6px; left: 8px; right: 8px; font-size: 0.7rem; color: #60a5fa; text-align: center; line-height: 1.1; font-weight: 500; overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
        .day.holiday { background: rgba(250, 204, 21, 0.12); }
        .day.early-dismissal { background: rgba(96, 165, 250, 0.12); }
        .day.in { background: rgba(34, 197, 94, 0.18); outline: 2px solid rgba(34,197,94,0.3); }
        .day.out { background: rgba(239, 68, 68, 0.18); outline: 2px solid rgba(239,68,68,0.3); }
        .day.pto { background: rgba(168, 85, 247, 0.18); outline: 2px solid rgba(168, 85, 247, 0.3); }
        .day.today { box-shadow: inset 0 0 0 2px var(--accent); }
        .day.selected { outline: 2px solid var(--yellow); }

        .details { margin-top: 18px; background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 16px; }
        .selected-row { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
        .selected-date { font-weight: 600; }
        .holiday-badge { color: var(--yellow); font-size: 0.9rem; }
        .holiday-message { margin-top: 8px; padding: 12px; background: rgba(250, 204, 21, 0.1); border: 1px solid rgba(250, 204, 21, 0.3); border-radius: 6px; color: var(--yellow); }
        .status-row { display: flex; gap: 8px; margin-top: 8px; flex-wrap: wrap; }
        .status-row button { padding: 8px 12px; background: var(--card); color: var(--text); border: 1px solid var(--border); border-radius: 6px; cursor: pointer; }
        .status-row button.primary { border-color: var(--green); color: #bbf7d0; }
        .status-row button.warning { border-color: var(--red); color: #fecaca; }
        .status-row button.pto-btn { border-color: var(--purple); color: #e9d5ff; }
        .notes textarea { width: 100%; margin-top: 6px; padding: 8px; background: #0b0f1a; color: var(--text); border: 1px solid var(--border); border-radius: 6px; resize: vertical; }
        .notes textarea:disabled { opacity: 0.5; cursor: not-allowed; background: #05080f; }
        .footer { margin-top: 24px; text-align: center; color: var(--muted); font-size: 0.8rem; opacity: 0.7; }
        
        /* Spinner Styles */
        .spinner-overlay {
          position: fixed;
          top: 0;
          left: 0;
          right: 0;
          bottom: 0;
          background: rgba(15, 23, 42, 0.85);
          display: flex;
          align-items: center;
          justify-content: center;
          z-index: 9999;
          backdrop-filter: blur(2px);
        }
        .spinner-container {
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 16px;
        }
        .spinner {
          width: 50px;
          height: 50px;
          border: 4px solid rgba(96, 165, 250, 0.3);
          border-top: 4px solid #60a5fa;
          border-radius: 50%;
          animation: spin 1s linear infinite;
        }
        @keyframes spin {
          0% { transform: rotate(0deg); }
          100% { transform: rotate(360deg); }
        }
        .spinner-text {
          color: var(--text);
          font-size: 1rem;
          font-weight: 500;
          margin: 0;
          letter-spacing: 0.5px;
        }
        
        /* Error Alert Styles */
        .error-alert {
          position: fixed;
          bottom: 20px;
          right: 20px;
          background: var(--card);
          border: 1px solid #dc2626;
          border-radius: 8px;
          padding: 16px;
          max-width: 400px;
          box-shadow: 0 10px 15px -3px rgba(0, 0, 0, 0.3);
          z-index: 9998;
          animation: slideIn 0.3s ease-out;
        }
        @keyframes slideIn {
          from {
            transform: translateX(450px);
            opacity: 0;
          }
          to {
            transform: translateX(0);
            opacity: 1;
          }
        }
        .error-content {
          display: flex;
          gap: 12px;
          align-items: flex-start;
        }
        .error-icon {
          font-size: 1.5rem;
          flex-shrink: 0;
        }
        .error-body {
          flex: 1;
          min-width: 0;
        }
        .error-title {
          margin: 0 0 4px 0;
          color: #fca5a5;
          font-weight: 600;
          font-size: 0.95rem;
        }
        .error-details {
          margin: 0;
          color: var(--muted);
          font-size: 0.85rem;
          line-height: 1.4;
        }
        .error-close {
          background: none;
          border: none;
          color: var(--muted);
          cursor: pointer;
          font-size: 1.2rem;
          padding: 0;
          flex-shrink: 0;
          transition: color 0.2s;
        }
        .error-close:hover {
          color: var(--text);
        }
        .error-actions {
          display: flex;
          gap: 8px;
          margin-top: 12px;
          padding-top: 12px;
          border-top: 1px solid rgba(220, 38, 38, 0.2);
        }
        .error-retry-btn {
          flex: 1;
          padding: 8px 12px;
          background: #dc2626;
          color: white;
          border: none;
          border-radius: 4px;
          cursor: pointer;
          font-size: 0.85rem;
          font-weight: 500;
          transition: background 0.2s;
        }
        .error-retry-btn:hover {
          background: #b91c1c;
        }
        
        @media (max-width: 720px) {
          .selected-row { grid-template-columns: 1fr; }
          tbody td.day { height: 64px; }
          .error-alert {
            left: 10px;
            right: 10px;
            bottom: 10px;
            max-width: none;
          }
        }
      `}</style>
    </div>
   );
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}
