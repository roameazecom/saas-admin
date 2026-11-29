// Restaurant login accounts (owner / admin / manager): who can log in to the counter and the online
// owner dashboard (apn.happypiecafe.in/owner), and a way to set a new password when it is forgotten.
import { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import toast from 'react-hot-toast';
import { KeyRound, ShieldCheck, ShieldAlert, X } from 'lucide-react';

export default function LoginAccounts({ vendor }) {
  const [accounts, setAccounts] = useState([]);
  const [loading, setLoading] = useState(false);
  const [editing, setEditing] = useState(null); // account being given a new password
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    if (!vendor?.id) return;
    setLoading(true);
    try {
      const res = await axios.get(`/api/vendors/${vendor.id}/login-accounts`);
      setAccounts(Array.isArray(res.data) ? res.data : []);
    } catch (e) {
      toast.error(e.response?.data?.error || 'Could not load login accounts');
    } finally {
      setLoading(false);
    }
  }, [vendor?.id]);

  useEffect(() => { load(); }, [load]);

  const close = () => { setEditing(null); setPw(''); setPw2(''); };

  const save = async (e) => {
    e.preventDefault();
    if (pw.length < 8) return toast.error('Password must be at least 8 characters.');
    if (/^\d+$/.test(pw)) return toast.error('Use letters and numbers, not only digits.');
    if (pw !== pw2) return toast.error('The two passwords do not match.');
    setSaving(true);
    try {
      await axios.post(`/api/vendors/${vendor.id}/login-accounts/${editing.id}/password`, { password: pw });
      toast.success(`New password set for ${editing.name}. Share it with them privately.`);
      close();
      load();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not set the password');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="bg-slate-950 border border-slate-800 rounded-2xl p-4">
      <div className="flex items-center justify-between mb-3">
        <div>
          <span className="text-[10px] font-black uppercase tracking-wider text-slate-500 block">Login accounts</span>
          <span className="text-xs text-slate-400">Owner dashboard: apn.happypiecafe.in/owner · code <b className="text-slate-200">{vendor?.vendor_code || '—'}</b></span>
        </div>
        <button type="button" onClick={load} className="text-xs font-bold text-slate-400 hover:text-white">Refresh</button>
      </div>

      {loading ? (
        <p className="text-xs text-slate-500">Loading…</p>
      ) : accounts.length === 0 ? (
        <p className="text-xs text-slate-500">No owner, admin or manager accounts yet.</p>
      ) : (
        <ul className="divide-y divide-slate-800">
          {accounts.map((a) => (
            <li key={a.id} className="py-2 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm font-bold text-white truncate">{a.name} <span className="text-[10px] uppercase text-slate-500 font-black ml-1">{a.role}</span></div>
                <div className="text-xs text-slate-400 truncate">{a.email || a.phone || 'No email or phone — cannot log in online'}</div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {a.has_password
                  ? <span className="flex items-center gap-1 text-[11px] font-bold text-emerald-400"><ShieldCheck className="w-3.5 h-3.5" />Password set</span>
                  : <span className="flex items-center gap-1 text-[11px] font-bold text-amber-400"><ShieldAlert className="w-3.5 h-3.5" />No password</span>}
                <button
                  type="button"
                  onClick={() => { setEditing(a); setPw(''); setPw2(''); }}
                  className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold rounded-lg flex items-center gap-1"
                >
                  <KeyRound className="w-3.5 h-3.5" /> {a.has_password ? 'Reset password' : 'Set password'}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {editing && (
        <form onSubmit={save} className="mt-3 p-3 rounded-xl border border-slate-700 bg-slate-900 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-sm font-black text-white">New password for {editing.name}</span>
            <button type="button" onClick={close} aria-label="Cancel" className="text-slate-400 hover:text-white"><X className="w-4 h-4" /></button>
          </div>
          <p className="text-[11px] text-slate-400">They log in with <b className="text-slate-200">{editing.email || editing.phone}</b>. Their current online sessions will end.</p>
          <input type="password" autoComplete="new-password" placeholder="New password (8+ characters)" value={pw} onChange={(e) => setPw(e.target.value)}
            className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-sm text-white focus:outline-none focus:ring-2 focus:ring-emerald-500" />
          <input type="password" autoComplete="new-password" placeholder="Type it again" value={pw2} onChange={(e) => setPw2(e.target.value)}
            className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-sm text-white focus:outline-none focus:ring-2 focus:ring-emerald-500" />
          <button type="submit" disabled={saving} className="w-full py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-sm font-black rounded-lg">
            {saving ? 'Saving…' : 'Save new password'}
          </button>
        </form>
      )}
    </div>
  );
}
