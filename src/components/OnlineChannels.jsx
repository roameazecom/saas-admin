// Online ordering channels for one restaurant (QuickerBite now; Zomato/Swiggy later).
// The SaaS admin switches a channel on, then the owner connects it from the online owner dashboard
// (apn.happypiecafe.in/owner → Online channels). Switching off disconnects every live link at once.
import { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import toast from 'react-hot-toast';
import { Link2 } from 'lucide-react';

const fmt = (v) => {
  if (!v) return '—';
  try {
    return new Date(v).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  } catch {
    return '—';
  }
};

export default function OnlineChannels({ vendor }) {
  const [data, setData] = useState({ channels: [], links: [] });
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(null);

  const load = useCallback(async () => {
    if (!vendor?.id) return;
    setLoading(true);
    try {
      const res = await axios.get(`/api/vendors/${vendor.id}/channels`);
      setData({ channels: res.data?.channels || [], links: res.data?.links || [] });
    } catch (e) {
      toast.error(e.response?.data?.error || 'Could not load online channels');
    } finally {
      setLoading(false);
    }
  }, [vendor?.id]);

  useEffect(() => { load(); }, [load]);

  const toggle = async (c) => {
    const turnOn = !c.enabled;
    const links = data.links.filter((l) => l.channel === c.id).length;
    if (!turnOn && links > 0 && !window.confirm(`Switch off ${c.name}? This disconnects ${links} connected outlet(s) and their orders stop.`)) return;
    setBusy(c.id);
    try {
      const res = await axios.put(`/api/vendors/${vendor.id}/channels/${c.id}`, { enabled: turnOn });
      toast.success(turnOn ? `${c.name} switched on. The owner can now connect it.` : `${c.name} switched off${res.data?.revoked ? ` (${res.data.revoked} disconnected)` : ''}.`);
      load();
    } catch (e) {
      toast.error(e.response?.data?.error || 'Could not change the channel');
    } finally {
      setBusy(null);
    }
  };

  const revoke = async (l) => {
    if (!window.confirm(`Disconnect ${l.outlet_name || 'this outlet'}? Its orders stop until the owner connects again.`)) return;
    setBusy(l.id);
    try {
      await axios.post(`/api/vendors/${vendor.id}/channels/links/${l.id}/revoke`);
      toast.success('Disconnected');
      load();
    } catch (e) {
      toast.error(e.response?.data?.error || 'Could not disconnect');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="bg-slate-950 border border-slate-800 rounded-2xl p-4">
      <div className="flex items-center justify-between mb-3">
        <div>
          <span className="text-[10px] font-black uppercase tracking-wider text-slate-500 flex items-center gap-1"><Link2 className="w-3 h-3" />Online channels</span>
          <span className="text-xs text-slate-400">Switch on here; the owner connects it at /owner → Online channels</span>
        </div>
        <button type="button" onClick={load} className="text-xs font-bold text-slate-400 hover:text-white">Refresh</button>
      </div>

      {loading && data.channels.length === 0 ? (
        <p className="text-xs text-slate-500">Loading…</p>
      ) : (
        <ul className="divide-y divide-slate-800">
          {data.channels.map((c) => {
            const links = data.links.filter((l) => l.channel === c.id);
            return (
              <li key={c.id} className="py-2.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm font-bold text-white">{c.name}</div>
                    <div className="text-xs text-slate-400">
                      {!c.available ? 'Coming soon (needs partner approval)' : c.enabled ? `On · ${links.length} outlet(s) connected` : 'Off'}
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={c.enabled}
                    aria-label={`${c.name} ${c.enabled ? 'on' : 'off'}`}
                    disabled={!c.available || busy === c.id}
                    onClick={() => toggle(c)}
                    className={`relative w-11 h-6 rounded-full transition shrink-0 disabled:opacity-40 ${c.enabled ? 'bg-emerald-500' : 'bg-slate-700'}`}
                  >
                    <span className={`absolute top-0.5 w-5 h-5 rounded-full bg-white transition-all ${c.enabled ? 'left-[22px]' : 'left-0.5'}`} />
                  </button>
                </div>
                {links.length > 0 && (
                  <ul className="mt-2 space-y-1">
                    {links.map((l) => (
                      <li key={l.id} className="flex items-center justify-between gap-2 bg-slate-900 rounded-lg px-2.5 py-1.5">
                        <div className="min-w-0 text-xs">
                          <div className="text-slate-200 font-bold truncate">{l.outlet_name || 'Outlet'}</div>
                          <div className="text-slate-500">Since {fmt(l.created_at)} · last call {fmt(l.last_seen_at)}</div>
                        </div>
                        <button
                          type="button"
                          disabled={busy === l.id}
                          onClick={() => revoke(l)}
                          className="px-2 py-1 bg-slate-800 hover:bg-rose-700 text-white text-[11px] font-bold rounded-lg disabled:opacity-40"
                        >
                          Disconnect
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
