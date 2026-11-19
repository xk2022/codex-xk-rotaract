import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { api, ApiError } from "./api";
import type { Club, ManagedClub, Me } from "./api";
import { clubDraft, clubChanges, rebaseClubDraft, canRenameClub, canManageClub, effectiveRoles } from "./organizationModel";

type Props = {
  me: Me;
  revision: number;
  onMe: (me: Me) => void;
  onDirty: (dirty: boolean) => void;
  onBusy: (busy: boolean) => void;
  onExpired: () => void;
};
const roleNames: Record<string, string> = {
  club_president: "社長", club_secretary: "秘書", club_manager: "一般社團管理者",
  club_backup: "社團備援帳號", district_manager: "地區管理者",
};
export default function OrganizationSettings({ me, revision, onMe, onDirty, onBusy, onExpired }: Props) {
  const [clubs, setClubs] = useState<Club[]>([]);
  const [selected, setSelected] = useState("");
  const selectedRef = useRef("");
  const [base, setBase] = useState<ManagedClub | null>(null);
  const [draft, setDraft] = useState<ReturnType<typeof clubDraft> | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const authorized = !!base && canManageClub(me, base);
  const canRename = !!base && canRenameClub(me, base);
  const dirty = !!base && !!draft && !!clubChanges(base, draft, canRename);
  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);
  useEffect(() => {
    onBusy(busy);
    return () => onBusy(false);
  }, [busy, onBusy]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function clear() {
    selectedRef.current = "";
    setSelected("");
    setBase(null);
    setDraft(null);
    setConflict(false);
    onDirty(false);
  }
  useEffect(() => {
    if (base && !canManageClub(me, base)) {
      clear();
      setClubs([]);
      setNotice("管理權限已更新，已移除失效社團與未儲存資料。");
    }
  }, [me.roles, base]);
  function adopt(club: ManagedClub) {
    if (!mounted.current) return;
    setBase(club);
    setDraft(clubDraft(club));
    setConflict(false);
  }
  async function read(id: string) {
    const club = await api.managedClub(id);
    if (mounted.current && selectedRef.current === id) adopt(club);
    return club;
  }
  async function access() {
    const current = await api.me();
    if (!mounted.current) return { current, ids: [] as string[] };
    // Revoke a known loaded scope immediately, even if the following overview fails.
    if (base && !canManageClub(current, base)) {
      clear();
      setClubs([]);
      setNotice("管理權限已更新，已移除失效社團與未儲存資料。");
    }
    onMe(current);
    const allowed = await api.managedClubs();
    if (!mounted.current) return { current, ids: [] as string[] };
    // Keep only selection labels; private management data belongs to the active form.
    setClubs(allowed.map(({ id, name, districtId, clubTypeCode }) => ({ id, name, districtId, clubTypeCode })));
    return { current, ids: allowed.map((club) => club.id) };
  }
  async function refreshAccess() {
    const { ids } = await access();
    if (!mounted.current) return;
    if (selectedRef.current && ids.includes(selectedRef.current)) return;
    const previous = selectedRef.current;
    clear();
    if (previous) setNotice("管理權限已更新，已移除失效社團與未儲存資料。");
    if (ids[0]) {
      selectedRef.current = ids[0];
      setSelected(ids[0]);
      await read(ids[0]);
    }
  }
  async function handleError(e: unknown) {
    if (!mounted.current) return;
    setError(e instanceof Error ? e.message : "操作未完成，請重新讀取。");
    if (e instanceof ApiError && e.status === 409) setConflict(true);
    if (e instanceof ApiError && e.status === 401) onExpired();
    if (e instanceof ApiError && e.status === 403) {
      clear();
      setClubs([]);
      try { await refreshAccess(); }
      catch (check) {
        if (check instanceof ApiError && check.status === 401) onExpired();
      }
    }
  }
  async function run(action: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try { await action(); }
    catch (e) { await handleError(e); }
    finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  useEffect(() => {
    void run(refreshAccess);
    // Explicit permission refresh preserves a still-authorized draft and its version.
  }, [revision]);

  async function reload(keepDraft: boolean) {
    if (!base || !draft) return;
    if (!keepDraft && dirty && !window.confirm("讀取最新資料將捨棄社團草稿，確定繼續？")) return;
    const original = base, savedDraft = draft;
    await run(async () => {
      const { current, ids } = await access();
      if (!ids.includes(original.id)) {
        clear();
        throw new ApiError(403, "目前已無此社團的管理權限。");
      }
      const latest = await api.managedClub(original.id);
      if (!mounted.current) return;
      setBase(latest);
      setDraft(keepDraft ? rebaseClubDraft(original, savedDraft, latest, canRenameClub(current, latest)) : clubDraft(latest));
      setConflict(false);
      setNotice(keepDraft ? "已讀取最新版本並保留你修改的欄位。請確認其他人的更新後，再儲存。" : "已讀取最新社團資料。");
    });
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!base || !draft || conflict) return;
    const original = base, savedDraft = draft;
    await run(async () => {
      const { current, ids } = await access();
      if (!ids.includes(original.id)) {
        clear();
        throw new ApiError(403, "目前已無此社團的管理權限，無法儲存。");
      }
      const patch = clubChanges(original, savedDraft, canRenameClub(current, original));
      if (!patch) { setNotice("目前沒有可儲存的變更。"); return; }
      const updated = await api.updateClub(original.id, patch);
      if (!mounted.current) return;
      adopt(updated);
      setClubs((values) => values.map((club) => club.id === updated.id ? { ...club, name: updated.name } : club));
      setNotice("社團資料已儲存。");
    });
  }
  return <section className="live-organization" aria-label="社團設定" aria-busy={busy}>
    <h2>社團資料管理</h2>
    <p>選擇目前有權管理的社團，維護介紹、聯絡方式及公開設定。</p>
    {error && <p className="live-alert" role="alert">{error}</p>}
    {notice && <p className="live-notice" role="status">{notice}</p>}
    {busy && <p role="status">正在讀取或儲存社團資料…</p>}
    {!busy && !clubs.length && <p>目前沒有可管理的社團。</p>}
    {!!clubs.length && <label>管理社團<select value={selected} disabled={busy} onChange={(event) => {
      const id = event.target.value;
      if (dirty && !window.confirm("切換社團將捨棄尚未儲存的草稿，確定繼續？")) return;
      void run(async () => {
        clear();
        selectedRef.current = id;
        setSelected(id);
        await read(id);
      });
    }}><option value="" disabled>請選擇管理社團</option>{clubs.map((club) => <option key={club.id} value={club.id}>{club.name}（{club.clubTypeCode}）</option>)}</select></label>}
    {base && draft && authorized && <section className="live-card">
      <h3>{base.name}</h3>
      <p>目前有效職務與任期：</p>
      <ul>{effectiveRoles(me).filter((role) => (role.scope.scopeType === "club" && role.scope.scopeId === base.id) || (role.role === "district_manager" && role.scope.scopeType === "district" && role.scope.scopeId === base.districtId)).map((role, index) => <li key={`${role.role}-${index}`}>{roleNames[role.role] || role.role} · {new Date(role.startsAt).toLocaleString("zh-TW")} 至 {new Date(role.endsAt).toLocaleString("zh-TW")}</li>)}</ul>
      <p>資料版本：{base.version}</p>
      {conflict && <p role="status">其他人已更新社團資料，草稿仍保留。請先讀取最新資料，再確認及儲存；不會自動覆寫。</p>}
      <div className="live-tabs">
        <button type="button" disabled={busy} onClick={() => void reload(true)}>讀取最新並保留草稿</button>
        <button type="button" disabled={busy} onClick={() => void reload(false)}>捨棄草稿並讀取最新</button>
      </div>
      <form onSubmit={(event) => void save(event)}>
        <fieldset disabled={busy} className="live-organization-fields">
          {canRename && <label>社團名稱<input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} required maxLength={100} /></label>}
          <label>社團介紹<textarea value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} rows={5} maxLength={5000} /></label>
          <label>社團聯絡 Email<input type="email" value={draft.contactEmail} onChange={(e) => setDraft({ ...draft, contactEmail: e.target.value })} maxLength={254} /></label>
          <label>社團網站<input type="url" pattern="https?://.*" value={draft.website} onChange={(e) => setDraft({ ...draft, website: e.target.value })} maxLength={2048} /></label>
          <label className="live-checkbox"><input type="checkbox" checked={draft.emailVisible} onChange={(e) => setDraft({ ...draft, emailVisible: e.target.checked })} />公開社團 Email</label>
          <label className="live-checkbox"><input type="checkbox" checked={draft.websiteVisible} onChange={(e) => setDraft({ ...draft, websiteVisible: e.target.checked })} />公開社團網站</label>
          <p>社群連結沿用原資料及公開設定。社團聯絡資料與會員私人聯絡資料分開管理。</p>
          <button className="primary" disabled={busy || conflict || !dirty}>儲存社團資料</button>
        </fieldset>
      </form>
    </section>}
  </section>;
}
