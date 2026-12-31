// A restaurant's people: change someone's role, and set the online password of an owner
// (owner dashboard: apn.happypiecafe.in/owner).
import { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import toast from 'react-hot-toast';
import { KeyRound, ShieldCheck, ShieldAlert, UserCog, X } from 'lucide-react';

const ROLES = [['owner', 'Owner'], ['admin', 'Admin'], ['manager', 'Manager'], ['cashier', 'Cashier'], ['waiter', 'Waiter'], ['kitchen', 'Kitchen'], ['chef', 'Chef'], ['helper_chef', 'Helper chef'], ['dishwasher', 'Dishwasher'], ['cleaner', 'Cleaner'], ['gardener', 'Gardener'], ['maintenance', 'Repairs'], ['staff', 'Other staff']];
const roleName = (r) => (ROLES.find(([id]) => id === String(r || '').toLowerCase()) || [null, String(r || 'No role').replace(/_/g, ' ')])[1];
const OWNER_LEVEL = ['owner', 'admin'];
const REFUSED = { LAST_ADMIN: 'it is the only admin at the counter', ROLE_NOT_FOUND: 'the counter does not have this role', PERSON_NOT_FOUND: 'the person is not at this counter' };

export default function LoginAccounts({ vendor }) {
  const [accounts, setAccounts] = useState([]);
  const [loading, setLoading] = useState(false);
  const [editing, setEditing] = useState(null); // account being given a new password
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [saving, setSaving] = useState(false);
  const [roleFor, setRoleFor] = useState(null); // { person, role }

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

  const changeRole = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      await axios.post(`/api/vendors/${vendor.id}/login-accounts/${roleFor.person.id}/role`, { role: roleFor.role });
      toast.success(`${roleFor.person.name} is now ${roleName(roleFor.role)}. The counter follows with its next upload.`);
      setRoleFor(null);
      load();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not change the role');
    } finally {
      setSaving(false);
    }
  };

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
          <span className="text-[10px] font-black uppercase tracking-wider text-slate-500 block">People and roles</span>
          <span className="text-xs text-slate-400">Owner dashboard: apn.happypiecafe.in/owner (owner and admin only)</span>
        </div>
        <button type="button" onClick={load} className="text-xs font-bold text-slate-400 hover:text-white">Refresh</button>
      </div>

      {loading ? (
        <p className="text-xs text-slate-500">Loading…</p>
      ) : accounts.length === 0 ? (
        <p className="text-xs text-slate-500">No people yet.</p>
      ) : (
        <ul className="divide-y divide-slate-800">
          {accounts.map((a) => (
            <li key={a.id} className="py-2 flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm font-bold text-white truncate">{a.name} <span className="text-[10px] uppercase text-slate-500 font-black ml-1">{roleName(a.role)}</span></div>
                <div className="text-xs text-slate-400 truncate">{a.email || a.phone || 'No email or phone'}</div>
                {a.role_change?.status === 'waiting' && <div className="text-[11px] font-bold text-amber-400">Waiting for the counter to take the new role</div>}
                {a.role_change?.status === 'refused' && <div className="text-[11px] font-bold text-rose-400">Not changed to {roleName(a.role_change.role)}: {REFUSED[a.role_change.reason] || 'the counter refused it'}</div>}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {a.can_sign_in_online && (a.has_password
                  ? <span className="flex items-center gap-1 text-[11px] font-bold text-emerald-400"><ShieldCheck className="w-3.5 h-3.5" />Password set</span>
                  : <span className="flex items-center gap-1 text-[11px] font-bold text-amber-400"><ShieldAlert className="w-3.5 h-3.5" />No password</span>)}
                <button type="button" onClick={() => { close(); setRoleFor({ person: a, role: '' }); }} className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold rounded-lg flex items-center gap-1">
                  <UserCog className="w-3.5 h-3.5" /> Change role
                </button>
                {a.can_sign_in_online && <button
                  type="button"
                  onClick={() => { setRoleFor(null); setEditing(a); setPw(''); setPw2(''); }}
                  className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold rounded-lg flex items-center gap-1"
                >
                  <KeyRound className="w-3.5 h-3.5" /> {a.has_password ? 'Reset password' : 'Set password'}
                </button>}
              </div>
            </li>
          ))}
        </ul>
      )}

      {roleFor && (
        <form onSubmit={changeRole} className="mt-3 p-3 rounded-xl border border-slate-700 bg-slate-900 space-y-2">
          <div className="flex items-center justify-between">
            <label htmlFor="new-role" className="text-sm font-black text-white">New role for {roleFor.person.name}</label>
            <button type="button" onClick={() => setRoleFor(null)} aria-label="Cancel" className="text-slate-400 hover:text-white"><X className="w-4 h-4" /></button>
          </div>
          <select id="new-role" required value={roleFor.role} onChange={(e) => setRoleFor({ ...roleFor, role: e.target.value })}
            className="w-full px-3 py-2 bg-slate-950 border border-slate-700 rounded-lg text-sm text-white focus:outline-none focus:ring-2 focus:ring-emerald-500">
            <option value="" disabled>Now: {roleName(roleFor.person.role)}. Choose the new role</option>
            {ROLES.filter(([id]) => id !== String(roleFor.person.role || '').toLowerCase()).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
          {OWNER_LEVEL.includes(roleFor.role) && <p className="text-[11px] font-bold text-amber-400">Owner and Admin see all sales, money and private reports, at the counter and online.</p>}
          <p className="text-[11px] text-slate-400">They are signed out and sign in again. At the counter it changes within a few minutes, when the POS is open and online.</p>
          <button type="submit" disabled={saving || !roleFor.role} className="w-full py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-sm font-black rounded-lg">
            {saving ? 'Saving…' : 'Change role'}
          </button>
        </form>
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
