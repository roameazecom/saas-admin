// SaaS admin: the banner shown on every restaurant's POS dashboard.
// Restaurants download it once each morning (and keep a copy for offline use), so changes reach
// them by the next morning, or immediately if their admin taps "Refresh banner".
import { useCallback, useEffect, useMemo, useState } from 'react';
import axios from 'axios';
import toast from 'react-hot-toast';
import { Image as ImageIcon, Plus, Trash2, Pencil, Megaphone, X, Upload } from 'lucide-react';

const THEMES = {
  brand: { label: 'Brand (green)', box: 'bg-emerald-50 border-emerald-200', title: 'text-emerald-950', text: 'text-emerald-900/80', btn: 'bg-emerald-700' },
  offer: { label: 'Offer (orange)', box: 'bg-orange-50 border-orange-200', title: 'text-orange-950', text: 'text-orange-900/80', btn: 'bg-orange-600' },
  info: { label: 'Info (blue)', box: 'bg-sky-50 border-sky-200', title: 'text-sky-950', text: 'text-sky-900/80', btn: 'bg-sky-700' },
  alert: { label: 'Important (red)', box: 'bg-rose-50 border-rose-200', title: 'text-rose-950', text: 'text-rose-900/80', btn: 'bg-rose-700' }
};
const EMPTY = { id: null, title: '', message: '', image_data: null, image_url: '', cta_label: '', cta_url: '', theme: 'brand', target_vendor_id: '', starts_on: '', ends_on: '', is_active: true, priority: 0, has_image: false };
const today = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

function statusOf(b) {
  if (!Number(b.is_active)) return { label: 'Off', cls: 'bg-slate-700 text-slate-300' };
  const t = today();
  if (b.starts_on && String(b.starts_on).slice(0, 10) > t) return { label: 'Scheduled', cls: 'bg-sky-500/20 text-sky-300' };
  if (b.ends_on && String(b.ends_on).slice(0, 10) < t) return { label: 'Ended', cls: 'bg-slate-700 text-slate-400' };
  return { label: 'Live', cls: 'bg-emerald-500/20 text-emerald-300' };
}

// Resize big photos in the browser so the banner stays small for restaurants on slow internet.
function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    if (!/^image\/(png|jpe?g|webp|gif)$/i.test(file.type)) { reject(new Error('Use a PNG, JPG, WEBP or GIF image.')); return; }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read the image.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Could not open the image.'));
      img.onload = () => {
        const maxW = 1400;
        const scale = Math.min(1, maxW / img.width);
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        let q = 0.85;
        let out = canvas.toDataURL('image/jpeg', q);
        while (out.length > 900 * 1024 && q > 0.4) { q -= 0.1; out = canvas.toDataURL('image/jpeg', q); }
        if (out.length > 950 * 1024) reject(new Error('Image is too large even after compressing. Use a smaller image.'));
        else resolve(out);
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

export function BannerPreview({ banner, image }) {
  const t = THEMES[banner.theme] || THEMES.brand;
  return (
    <div className={`flex items-stretch overflow-hidden rounded-xl border ${t.box}`}>
      {image && <img src={image} alt="" className="h-28 w-40 shrink-0 object-cover sm:w-48" />}
      <div className="flex min-w-0 flex-1 flex-col justify-center gap-1 px-4 py-3">
        <p className={`text-sm font-black ${t.title}`}>{banner.title || 'Banner title'}</p>
        {banner.message && <p className={`text-xs ${t.text}`}>{banner.message}</p>}
        {banner.cta_label && banner.cta_url && (
          <span className={`mt-1 inline-flex w-fit rounded-lg px-3 py-1.5 text-xs font-bold text-white ${t.btn}`}>{banner.cta_label}</span>
        )}
      </div>
    </div>
  );
}

export default function PosBannerManager({ vendors = [] }) {
  const [banners, setBanners] = useState([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(null);
  const [saving, setSaving] = useState(false);
  const vendorName = useMemo(() => new Map(vendors.map((v) => [Number(v.id), v.business_name || v.name || `Vendor #${v.id}`])), [vendors]);

  const load = useCallback(async () => {
    try {
      const res = await axios.get('/api/pos-banners');
      setBanners(Array.isArray(res.data) ? res.data : []);
    } catch (e) {
      toast.error(e.response?.data?.error || 'Could not load banners');
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const openEdit = async (b) => {
    if (!b) { setEditing({ ...EMPTY }); return; }
    try {
      const res = await axios.get(`/api/pos-banners/${b.id}`);
      const full = res.data;
      setEditing({
        ...EMPTY, ...full,
        target_vendor_id: full.target_vendor_id || '',
        starts_on: full.starts_on ? String(full.starts_on).slice(0, 10) : '',
        ends_on: full.ends_on ? String(full.ends_on).slice(0, 10) : '',
        is_active: Number(full.is_active) === 1,
        image_url: full.image_url || ''
      });
    } catch {
      toast.error('Could not open this banner');
    }
  };

  const set = (k, v) => setEditing((e) => ({ ...e, [k]: v }));

  const onImage = async (file) => {
    if (!file) return;
    try {
      const data = await fileToDataUrl(file);
      setEditing((e) => ({ ...e, image_data: data, image_url: '' }));
    } catch (e) {
      toast.error(e.message);
    }
  };

  const save = async () => {
    if (!editing.title.trim()) { toast.error('Title is required'); return; }
    setSaving(true);
    try {
      // The full banner (including its current image) was loaded for editing, so what is sent is the
      // complete new state: a removed image is cleared, an unchanged one is saved again as-is.
      await axios.post('/api/pos-banners', { ...editing, target_vendor_id: editing.target_vendor_id || null });
      toast.success(editing.id ? 'Banner updated. Restaurants get it by tomorrow morning.' : 'Banner created. Restaurants get it by tomorrow morning.');
      setEditing(null);
      load();
    } catch (e) {
      toast.error(e.response?.data?.error || 'Could not save the banner');
    } finally {
      setSaving(false);
    }
  };

  const remove = async (b) => {
    if (!window.confirm(`Delete the banner "${b.title}"? Restaurants will stop showing it after their next morning check.`)) return;
    try {
      await axios.delete(`/api/pos-banners/${b.id}`);
      toast.success('Banner deleted');
      load();
    } catch (e) {
      toast.error(e.response?.data?.error || 'Could not delete');
    }
  };

  const previewImage = editing ? (editing.image_data || editing.image_url || null) : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-black text-white"><Megaphone className="h-5 w-5 text-amber-400" />POS dashboard banner</h2>
          <p className="text-xs text-slate-400">Shown at the top of every restaurant's admin dashboard. Each POS downloads it once every morning and keeps a copy for offline use.</p>
        </div>
        <button onClick={() => openEdit(null)} className="flex items-center gap-1.5 rounded-xl bg-amber-600 px-4 py-2.5 text-xs font-black text-white hover:bg-amber-700">
          <Plus className="h-4 w-4" /> New banner
        </button>
      </div>

      {loading ? (
        <p className="text-sm text-slate-400">Loading…</p>
      ) : banners.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-700 p-10 text-center text-sm text-slate-400">No banners yet. Create one to show it on every POS dashboard.</div>
      ) : (
        <div className="grid gap-3 lg:grid-cols-2">
          {banners.map((b) => {
            const st = statusOf(b);
            return (
              <div key={b.id} className="rounded-2xl border border-slate-800 bg-slate-900 p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className={`rounded-md px-2 py-0.5 text-[10px] font-black uppercase ${st.cls}`}>{st.label}</span>
                      {b.has_image ? <ImageIcon className="h-3.5 w-3.5 text-slate-500" /> : null}
                    </div>
                    <p className="mt-1.5 truncate text-sm font-black text-white">{b.title}</p>
                    {b.message && <p className="line-clamp-2 text-xs text-slate-400">{b.message}</p>}
                    <p className="mt-2 text-[11px] text-slate-500">
                      {b.target_vendor_id ? `Only ${vendorName.get(Number(b.target_vendor_id)) || `vendor #${b.target_vendor_id}`}` : 'All restaurants'}
                      {' · '}{b.starts_on ? String(b.starts_on).slice(0, 10) : 'now'} → {b.ends_on ? String(b.ends_on).slice(0, 10) : 'no end'}
                    </p>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    <button onClick={() => openEdit(b)} className="rounded-lg p-2 text-slate-400 hover:bg-slate-800 hover:text-white" title="Edit"><Pencil className="h-4 w-4" /></button>
                    <button onClick={() => remove(b)} className="rounded-lg p-2 text-slate-400 hover:bg-rose-500/10 hover:text-rose-400" title="Delete"><Trash2 className="h-4 w-4" /></button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
      <p className="text-[11px] text-slate-500">If several banners are live, a restaurant sees its own targeted banner first, then the highest priority, then the most recently changed.</p>

      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={() => !saving && setEditing(null)}>
          <div className="max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded-2xl border border-slate-800 bg-slate-950 p-5" onClick={(e) => e.stopPropagation()}>
            <div className="mb-4 flex items-center justify-between">
              <h3 className="text-base font-black text-white">{editing.id ? 'Edit banner' : 'New banner'}</h3>
              <button onClick={() => setEditing(null)} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800"><X className="h-4 w-4" /></button>
            </div>

            <p className="mb-1 text-[11px] font-bold uppercase tracking-wide text-slate-500">Preview (as restaurants see it)</p>
            <div className="mb-5 rounded-xl bg-white p-3"><BannerPreview banner={editing} image={previewImage} /></div>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="sm:col-span-2 text-xs font-bold text-slate-300">Title *
                <input value={editing.title} maxLength={120} onChange={(e) => set('title', e.target.value)} className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white" placeholder="e.g. New: WhatsApp bills are here" />
              </label>
              <label className="sm:col-span-2 text-xs font-bold text-slate-300">Message
                <textarea value={editing.message || ''} maxLength={300} rows={2} onChange={(e) => set('message', e.target.value)} className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white" placeholder="One or two short lines" />
              </label>
              <div className="sm:col-span-2 text-xs font-bold text-slate-300">Image (optional, wide works best)
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  <label className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-200 hover:bg-slate-800">
                    <Upload className="h-3.5 w-3.5" /> Upload image
                    <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={(e) => onImage(e.target.files && e.target.files[0])} />
                  </label>
                  <span className="text-slate-500">or</span>
                  <input value={editing.image_url || ''} onChange={(e) => setEditing((x) => ({ ...x, image_url: e.target.value, image_data: null, has_image: false }))} className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white" placeholder="https://… image link" />
                  {(editing.image_data || editing.image_url) && (
                    <button type="button" onClick={() => setEditing((x) => ({ ...x, image_data: null, image_url: '', has_image: false }))} className="text-xs text-rose-400 hover:underline">Remove image</button>
                  )}
                </div>
              </div>
              <label className="text-xs font-bold text-slate-300">Button text
                <input value={editing.cta_label || ''} maxLength={40} onChange={(e) => set('cta_label', e.target.value)} className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white" placeholder="e.g. Learn more" />
              </label>
              <label className="text-xs font-bold text-slate-300">Button link
                <input value={editing.cta_url || ''} onChange={(e) => set('cta_url', e.target.value)} className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white" placeholder="https://…" />
              </label>
              <label className="text-xs font-bold text-slate-300">Colour
                <select value={editing.theme} onChange={(e) => set('theme', e.target.value)} className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white">
                  {Object.entries(THEMES).map(([k, t]) => <option key={k} value={k}>{t.label}</option>)}
                </select>
              </label>
              <label className="text-xs font-bold text-slate-300">Show to
                <select value={editing.target_vendor_id} onChange={(e) => set('target_vendor_id', e.target.value)} className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white">
                  <option value="">All restaurants</option>
                  {vendors.map((v) => <option key={v.id} value={v.id}>{v.business_name || v.name || `Vendor #${v.id}`}</option>)}
                </select>
              </label>
              <label className="text-xs font-bold text-slate-300">Start date (optional)
                <input type="date" value={editing.starts_on || ''} onChange={(e) => set('starts_on', e.target.value)} className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white" />
              </label>
              <label className="text-xs font-bold text-slate-300">End date (optional)
                <input type="date" value={editing.ends_on || ''} onChange={(e) => set('ends_on', e.target.value)} className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white" />
              </label>
              <label className="text-xs font-bold text-slate-300">Priority (higher wins)
                <input type="number" value={editing.priority} onChange={(e) => set('priority', e.target.value)} className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white" />
              </label>
              <label className="flex items-center gap-2 self-end pb-2 text-xs font-bold text-slate-300">
                <input type="checkbox" checked={editing.is_active} onChange={(e) => set('is_active', e.target.checked)} className="h-4 w-4" /> Banner is on
              </label>
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button onClick={() => setEditing(null)} className="rounded-xl px-4 py-2.5 text-xs font-bold text-slate-300 hover:bg-slate-800">Cancel</button>
              <button onClick={save} disabled={saving} className="rounded-xl bg-amber-600 px-5 py-2.5 text-xs font-black text-white hover:bg-amber-700 disabled:opacity-50">{saving ? 'Saving…' : 'Save banner'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
