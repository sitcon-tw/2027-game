'use client';

import Link from 'next/link';
import { useId, useRef, useState } from 'react';
import { actionsPath } from './api.js';
import { useDashboard, useDraft } from './dashboard.jsx';
import { actionPayload, bindingLabel, count, gameplayRanking, inventoryNames, inventoryQuantity, nameOf, number, parameters, phaseNames, planetNames, registryStatusNames, roleNames, rosterRoleNames, taipeiDateTimeInput, time } from './game.js';
import { CloseoutReport, decimal, HeatInputs, HeatPanel, LiveInsights, percentage, TaipeiTime } from './organizer-reports.jsx';
import { PlayerHistory } from './player-history.jsx';
import { Card, ChoiceGroup, DataTable, Field, Icon, NumberField } from './ui.jsx';

const none = [];
const identifierProps = { spellCheck: false, autoCapitalize: 'none', autoCorrect: 'off', autoComplete: 'off' };
const defaultStation = { stationId: '', name: '', packs: '1', limit: '1', remaining: '100', expectedRemaining: null, open: true, opensAt: '', closesAt: '' };
const unloaded = '尚未取得資料。';

function ActionForm({ id, title, action, submitLabel, tools, submitDisabled = false, submitForm, afterSubmit, children }) {
  const heading = useId();
  const { writable, busy, submit } = useDashboard();
  return (
    <form id={id} className="card action-form" action={actionsPath} method="post" aria-labelledby={heading}
      aria-busy={busy === action ? true : undefined} onSubmit={(event) => {
        event.preventDefault();
        if (writable) {
          const form = event.currentTarget;
          if (submitForm) submitForm(form, submit);
          else submit(actionPayload(action, form), title);
        }
      }}>
      <div className="section-heading"><h2 id={heading}>{title}</h2>{tools}</div>
      <fieldset className="form-controls" disabled={!writable}>
        <legend className="sr-only">{title}欄位</legend>
        {children}
        <div className="form-actions"><button type="submit" className="button filled" disabled={submitDisabled}>{submitLabel}</button></div>
        {afterSubmit}
      </fieldset>
    </form>
  );
}

function RegistryImport({ action, title, label, header }) {
  const id = useId();
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);

  async function importFile(form, submit) {
    if (reading) return;
    const field = form.elements.csv;
    const file = field.files[0];
    if (!file) return;
    field.value = '';
    setError('');
    if (file.size > 64000) {
      setError('CSV 檔案超過 64,000 位元組，請分批匯入。');
      return;
    }
    setReading(true);
    try {
      const list = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      if (form.isConnected) submit({ action, args: { list } }, title);
    } catch {
      setError('無法讀取 CSV，請確認檔案以 UTF-8 編碼。');
    } finally {
      setReading(false);
    }
  }
  return (
    <ActionForm title={title} action={action} submitLabel={title} submitForm={importFile} submitDisabled={reading}>
      <Field id={id} label={`${label} CSV（必填）`} help={`單欄 UTF-8 CSV，可用 ${header} 作為欄名。`}>
        <input id={id} name="csv" type="file" accept=".csv,text/csv" required disabled={reading}
          aria-describedby={`${id}-help${error ? ` ${id}-error` : ''}`} aria-invalid={error ? true : undefined}
          onChange={() => setError('')} />
      </Field>
      {error ? <p id={`${id}-error`} className="message error" role="alert">{error}</p> : null}
    </ActionForm>
  );
}

function RoleRosterImport() {
  const id = useId();
  const [list, setList] = useState('');
  const [report, setReport] = useState(null);
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);

  async function readFile(event) {
    const field = event.currentTarget;
    const file = field.files[0];
    if (!file) return;
    field.value = '';
    setError('');
    setList('');
    setReport(null);
    if (file.size > 64000) {
      setError('CSV 檔案超過 64,000 位元組，請分批匯入。');
      return;
    }
    setReading(true);
    try {
      setList(new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()));
    } catch {
      setError('無法讀取 CSV，請確認檔案以 UTF-8 編碼。');
    } finally {
      setReading(false);
    }
  }

  return (
    <ActionForm title="匯入角色名單" action="importRoleRoster" submitLabel="匯入角色名單"
      submitDisabled={reading || !list.trim()} submitForm={(form, submit) => {
        const payload = { action: 'importRoleRoster', args: { role: form.elements.role.value, list } };
        submit(payload, '匯入角色名單', { onResult: (result) => setReport(result?.rosterImport ?? null) });
      }}>
      <p className="hint">只為既有玩家加上名單標籤；不會建立帳號或變更 NFC 掃描權限。</p>
      <Field id={`${id}-role`} label="要加入的角色標籤">
        <select id={`${id}-role`} name="role" defaultValue="attendee" onChange={() => setReport(null)}>
          {Object.entries(rosterRoleNames).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </Field>
      <Field id={`${id}-csv`} label="從 CSV 檔案帶入名單">
        <input id={`${id}-csv`} type="file" accept=".csv,text/csv" disabled={reading} onChange={readFile}
          aria-describedby={error ? `${id}-error` : undefined} aria-invalid={error ? true : undefined} />
      </Field>
      {error ? <p id={`${id}-error`} className="message error" role="alert">{error}</p> : null}
      <Field id={`${id}-list`} label="角色名單 CSV（必填）"
        help="貼上或帶入 UTF-8 CSV，第一欄為 player_id（可含欄名）。只比對完整玩家 ID；請勿附上姓名、電子郵件或登入權杖。">
        <textarea id={`${id}-list`} rows={4} required maxLength={64000} disabled={reading} value={list}
          aria-describedby={`${id}-list-help`} {...identifierProps}
          onChange={(event) => { setList(event.target.value); setError(''); setReport(null); }} />
      </Field>
      {report ? <div className="report-content">
        <h3 className="report-heading">{nameOf(rosterRoleNames, report.role)}標籤匯入結果</h3>
        <dl className="stats">
          <div><dt>已比對</dt><dd>{number(report.matched)}</dd></div>
          <div><dt>新加上標籤</dt><dd>{number(report.added)}</dd></div>
          <div><dt>原已有此標籤</dt><dd>{number(report.unchanged)}</dd></div>
          <div><dt>未比對到的 ID</dt><dd>{number(report.unmatched.length)}</dd></div>
        </dl>
        {report.unmatched.length ? <details className="player-extra"><summary>查看未比對到的玩家 ID</summary>
          <div className="unmatched-ids" tabIndex={0} role="region" aria-label="未比對到的玩家 ID">
            <ul>{report.unmatched.map((id) => <li key={id}><code>{id}</code></li>)}</ul>
          </div>
        </details> : null}
      </div> : null}
    </ActionForm>
  );
}

function RegistryStatus({ status }) {
  return <span className={`chip ${status === 'active' ? 'positive' : 'secondary'}`}>{status == null ? '示範' : nameOf(registryStatusNames, status)}</span>;
}

function RegistryStatusButtons({ action, id, expectedStatus }) {
  const { submit, writable } = useDashboard();
  if (expectedStatus !== 'active' && expectedStatus !== 'disabled') return null;
  const change = (status, label) => submit({
    action, args: { [action === 'setUserStatus' ? 'playerId' : 'uid']: id, status, expectedStatus },
  }, label);
  const status = expectedStatus === 'active' ? 'disabled' : 'active';
  const label = status === 'active' ? '重新啟用' : '停用';
  return (
    <div className="registry-actions">
      <button type="button" className="button tonal compact" disabled={!writable}
        aria-label={`${label} ${id}`} onClick={() => change(status, label)}>{label}</button>
      <button type="button" className="button outlined compact" disabled={!writable}
        aria-label={`移除 ${id}`} onClick={() => change('removed', '移除')}>移除</button>
    </div>
  );
}

function Metric({ title, value, icon, children }) {
  return (
    <div className="metric">
      <dt><Icon name={icon} />{title}</dt>
      <dd>{value}{children}</dd>
    </div>
  );
}

export function Overview() {
  const { state } = useDashboard();
  const metrics = state?.metrics;
  const display = (value) => value == null ? '—' : number(value);
  const snapshot = [
    ['手牌總數', metrics?.handTotal], ['金幣總數', metrics?.coins],
    ['打卡掃描次數', state?.checkpoints?.reduce((total, entry) => total + count(entry.scans), 0)], ['管理操作紀錄', metrics?.auditActions],
  ];
  return (
    <div className="view overview">
      <Card title="現場數據">
        <dl className="metrics">
          <Metric title="已報到玩家" value={display(metrics?.checkedIn)} icon="players">{metrics ? <small> / {number(metrics.players)}</small> : null}</Metric>
          <Metric title="未開卡包" value={display(metrics?.packs)} icon="packs" />
          <Metric title="開放發卡站" value={display(state?.stations.filter((station) => station.isOpen).length)} icon="stations" />
        </dl>
        <dl className="stats">{snapshot.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{display(value)}</dd></div>)}</dl>
      </Card>
      <div className="overview-side">
        <Card title="活動階段" action={<Icon name="event" />}>
          <p className="phase-value">{nameOf(phaseNames, state?.phase)}</p>
          <Link className="button filled" href="/event" prefetch={false}>管理活動 <Icon name="arrow" /></Link>
        </Card>
        <Card title="常用操作">
          <div className="quick-links">
            <Link href="/players" prefetch={false}><Icon name="players" />管理玩家<Icon name="arrow" /></Link>
            <Link href="/stations" prefetch={false}><Icon name="stations" />管理發卡站<Icon name="arrow" /></Link>
            <Link href="/audit" prefetch={false}><Icon name="audit" />查看操作紀錄<Icon name="arrow" /></Link>
          </div>
        </Card>
      </div>
      <LiveInsights insights={state?.insights} heat={state?.heat} />
    </div>
  );
}

function ParameterForm() {
  const { state, writable, announce } = useDashboard();
  const [draft, setDraft] = useDraft('parameters', state?.parameters ?? {});
  return (
    <ActionForm id="parameters-form" title="遊戲參數" action="parameters" submitLabel="儲存遊戲參數"
      tools={<button className="button tonal" type="button" disabled={!writable} onClick={() => {
        setDraft(state.parameters ?? {});
        announce('已載入目前參數，尚未儲存。');
      }}>載入目前參數</button>}>
      <p className="hint">標籤任務數限 2、4、6 題。玩家下次儲存個人資料時，需符合標籤上下限；已產生的題目不會重抽。</p>
      <div className="form-grid">
        {parameters.map(([name, label, min, max, step]) => <NumberField key={name} id={`parameter-${name}`} name={name} label={`${label}（必填，${min}–${max}）`} min={min} max={max}
          step={step ?? 1} value={draft[name] ?? ''} onChange={(event) => setDraft({ ...draft, [name]: event.target.value })} />)}
      </div>
    </ActionForm>
  );
}

const emptyBooth = { boothId: '', name: '', url: '', hasTask: false, editing: false };

export function Booths() {
  const { state, writable, announce, submit } = useDashboard();
  const [draft, setDraft] = useDraft('booth', emptyBooth);
  const idInput = useRef(null);
  const nameInput = useRef(null);
  const addHeading = useRef(null);
  const booths = state?.booths ?? none;
  const editing = draft.editing && booths.some(({ id }) => id === draft.boothId);
  const title = editing ? '編輯攤位' : '新增攤位';
  const patch = (key, value) => setDraft({ ...draft, [key]: value });
  return (
    <div className="view">
      <Card title="攤位清單" action={<button className="button tonal" type="button" disabled={!writable} onClick={() => {
        setDraft(emptyBooth);
        idInput.current?.focus();
      }}>新增攤位</button>}>
        <DataTable caption="攤位設定、造訪與 NFC 綁定" empty={state ? '尚無攤位。' : unloaded}
          headings={['攤位', '識別碼', '網站', '任務', '造訪人數', '完成人數', 'NFC 標籤', '操作']}
          rows={booths.map(({ id, name, url, hasTask, visits, completions, boundUids }) => [
            id, name, id, <code>{url}</code>, hasTask ? '有任務' : '無任務', number(visits), hasTask ? number(completions) : '—',
            <BoundTags uids={boundUids} target={id} />,
            <div className="registry-actions">
              <button className="button tonal compact" type="button" disabled={!writable} aria-label={`編輯攤位 ${id}`} onClick={() => {
                setDraft({ boothId: id, name, url, hasTask, editing: true });
                nameInput.current?.focus();
                announce(`已載入 ${name}，尚未儲存。`);
              }}>編輯</button>
              <button className="button outlined compact" type="button" disabled={!writable} aria-label={`移除攤位 ${id}`}
                onClick={() => submit({ action: 'removeBooth', args: { boothId: id } }, '移除攤位', {
                  onResult: (next) => {
                    if (!next) return;
                    if (draft.boothId === id) setDraft(emptyBooth);
                    addHeading.current?.focus();
                  },
                })}>移除</button>
            </div>,
          ])} />
      </Card>
      <div className="two-columns">
        <div ref={addHeading} tabIndex={-1}>
          <ActionForm id="booth-form" title={title} action={editing ? 'booth' : 'addBooth'} submitLabel={editing ? '儲存攤位' : '建立攤位'}
            submitForm={(form, send) => send(actionPayload(editing ? 'booth' : 'addBooth', form), title, {
              onResult: (next) => { if (next && !editing) setDraft(emptyBooth); },
            })}>
            <Field id="event-booth-id" label="攤位識別碼（必填）" help="booth- 開頭，後接 1–40 個英文字母、數字或連字號。重新建立相同識別碼會保留原有造訪與完成紀錄。">
              <input ref={idInput} id="event-booth-id" name="boothId" required readOnly={editing} maxLength={46} pattern={String.raw`booth-[a-zA-Z0-9\-]{1,40}`}
                aria-describedby="event-booth-id-help" value={draft.boothId} onChange={(event) => patch('boothId', event.target.value)} {...identifierProps} />
            </Field>
            <Field id="event-booth-name" label="攤位名稱（必填）">
              <input ref={nameInput} id="event-booth-name" name="name" required maxLength={120} value={draft.name} onChange={(event) => patch('name', event.target.value)} />
            </Field>
            <Field id="event-booth-url" label="攤位網站（必填）" help="請輸入完整 HTTP 或 HTTPS 網址，不得含帳號或密碼。">
              <input id="event-booth-url" name="url" type="url" required maxLength={2048} aria-describedby="event-booth-url-help"
                value={draft.url} onChange={(event) => patch('url', event.target.value)} {...identifierProps} />
            </Field>
            <div className="check-field"><input id="event-booth-task" name="hasTask" type="checkbox" checked={draft.hasTask}
              onChange={(event) => patch('hasTask', event.target.checked)} /><label htmlFor="event-booth-task">此攤位有任務</label></div>
          </ActionForm>
        </div>
        <ActionForm title="綁定攤位 NFC 標籤" action="bindBoothTag" submitLabel="綁定 NFC 標籤">
          <Field id="event-booth-tag-target" label="攤位">
            <select id="event-booth-tag-target" name="boothId" defaultValue="" required>
              <option value="" disabled>選擇攤位</option>
              {booths.map(({ id, name }) => <option key={id} value={id}>{name}（{id}）</option>)}
            </select>
          </Field>
          <TagUidField id="event-booth-tag-uid" />
        </ActionForm>
      </div>
    </div>
  );
}

function EventControls() {
  const { state } = useDashboard();
  const [draft, setDraft] = useDraft('event-controls', state?.eventControls ?? {});
  return (
    <ActionForm title="對戰與商店" action="eventControls" submitLabel="儲存開放設定">
      <p className="hint">設定只在活動進行中生效。關閉對戰會取消尚未回掃的邀請，已開始的對戰會正常結算。</p>
      {[['battlesOpen', '開放對戰'], ['shopOpen', '開放商店']].map(([key, label]) => (
        <div className="check-field" key={key}>
          <input id={`control-${key}`} name={key} type="checkbox" checked={draft[key] === true}
            onChange={(event) => setDraft({ ...draft, [key]: event.target.checked })} />
          <label htmlFor={`control-${key}`}>{label}</label>
        </div>
      ))}
    </ActionForm>
  );
}

const agendaStatusNames = { scheduled: '未確認', confirmed: '已確認 · 等待發送', sent: '已發送', skipped: '已略過', cancelled: '已取消' };
const agendaDraft = { slot: '', endsAt: '' };
const agendaConfirmationDraft = { slot: '', packs: null };

function canEditAgenda(status) {
  return status === 'scheduled' || status === 'cancelled';
}

function AgendaRecommendation({ heat, terminal }) {
  if (!heat) return terminal ? '未計算' : '待計算';
  return (
    <details className="agenda-recommendation">
      <summary>建議每人 {number(heat.recommendedPacks)} 包{heat.present === 0 ? ' · 無活動' : ''}</summary>
      <HeatInputs heat={heat} className="agenda-heat-inputs" />
    </details>
  );
}

function AgendaSettings() {
  const { state, writable, submit, announce } = useDashboard();
  const [draft, setDraft] = useDraft('agenda-schedule', agendaDraft);
  const [confirmation, setConfirmation] = useDraft('agenda-confirmation', agendaConfirmationDraft);
  const slotInput = useRef(null);
  const slots = state?.agendaSlots ?? none;
  const editable = slots.filter(({ status }) => canEditAgenda(status));
  const selected = editable.find(({ slot }) => slot === confirmation.slot);
  const plannedDefault = selected?.recommendation?.recommendedPacks ?? state?.parameters?.agendaPacks;
  const existing = slots.find(({ slot }) => slot === draft.slot.trim());
  const locked = existing && !canEditAgenda(existing.status);
  const preparing = state?.phase === 'before' || state?.phase === 'active';
  return (
    <>
      <div className="two-columns">
        <ActionForm id="agenda-form" title="排定議程發包" action="scheduleAgenda" submitLabel="儲存議程排程"
          submitDisabled={!preparing || locked} submitForm={(form, send) => {
            const payload = actionPayload('scheduleAgenda', form);
            send(payload, '儲存議程排程', { onResult: (result) => {
              if (result) setConfirmation({ slot: payload.args.slot, packs: null });
            } });
          }}>
          <p className="hint">儲存排程不會發包。同一識別碼可更新未確認的時段；已確認且未發送的時段，須先取消再修改。</p>
          <Field id="agenda-slot" label="議程時段識別碼（必填）" help="例如 day1-session1。每個時段最多發送一次。">
            <input ref={slotInput} id="agenda-slot" name="slot" required maxLength={120} aria-describedby="agenda-slot-help"
              value={draft.slot} onChange={(event) => setDraft({ ...draft, slot: event.target.value })} {...identifierProps} />
          </Field>
          <Field id="agenda-ends-at" label="議程結束時間（台灣時間，必填）">
            <input id="agenda-ends-at" name="endsAt" type="datetime-local" required step="0.001" value={draft.endsAt}
              onChange={(event) => setDraft({ ...draft, endsAt: event.target.value })} />
          </Field>
          {locked ? <p className="hint">此時段目前為「{agendaStatusNames[existing.status]}」，無法儲存修改。</p> : null}
        </ActionForm>
        <ActionForm title="確認議程發包" action="confirmAgenda" submitLabel="確認議程發包"
          submitDisabled={!preparing || !editable.length} submitForm={(form, send) => {
            if (selected) send({ action: 'confirmAgenda', args: {
              slot: selected.slot, endsAt: selected.endsAt, packs: form.elements.packs.valueAsNumber,
            } }, '確認議程發包', { onResult: (result) => {
              if (result) setConfirmation(agendaConfirmationDraft);
            } });
          }}>
          <p className="hint">可在活動前或進行中確認尚未到期的時段。活動進行中到期時，會發給啟用且已報到的玩家；逾時確認會立即補發。</p>
          <Field id="agenda-confirm-slot" label="要確認的議程時段">
            <select id="agenda-confirm-slot" name="slot" required value={selected?.slot ?? ''}
              onChange={(event) => setConfirmation({ slot: event.target.value, packs: null })}>
              <option value="" disabled>選擇已儲存的時段</option>
              {editable.map(({ slot, endsAt }) => <option key={slot} value={slot}>{slot} · {time(endsAt)}</option>)}
            </select>
          </Field>
          <NumberField id="agenda-packs" name="packs" label="議程每人卡包數（1–3）" min={1} max={3}
            disabled={!selected} value={selected ? (confirmation.packs ?? plannedDefault ?? '') : ''}
            onChange={(event) => setConfirmation({ slot: selected.slot, packs: event.target.value })} />
          {selected ? <p className="hint">{selected.recommendation ? '系統建議' : '尚未計算，使用活動預設'}：每人 {number(plannedDefault)} 包。</p> : null}
        </ActionForm>
      </div>
      <Card title="議程發包排程與結果">
        <p className="hint">系統在議程結束前 5 分鐘起計算一次建議，並記錄實際計算時間。活動結束時，尚未發送的時段會標記為已略過。</p>
        <DataTable caption="議程發包排程、建議與發送結果" empty={state ? '尚無議程時段。' : unloaded}
          headings={['時段識別碼', '結束時間（台灣）', '狀態', '計畫包數／人', '系統建議（台灣時間）', '確認帳號', '實際收件人數', '發送時間（台灣）', '操作']}
          rows={slots.map(({ slot, endsAt, packs, status, recommendation, recipients, sentAt, confirmedBy }) => [
            slot, slot, <time dateTime={endsAt}>{time(endsAt)}</time>,
            <span className={`chip ${status === 'sent' ? 'positive' : 'secondary'}`}>{agendaStatusNames[status]}</span>,
            packs == null ? '—' : number(packs), <AgendaRecommendation heat={recommendation} terminal={status === 'sent' || status === 'skipped' || status === 'cancelled'} />,
            confirmedBy, recipients == null ? '—' : number(recipients), sentAt ? <time dateTime={sentAt}>{time(sentAt)}</time> : '—',
            <div className="registry-actions">
              {canEditAgenda(status) ? <button className="button tonal compact" type="button" disabled={!writable || !preparing}
                aria-label={`編輯議程時段 ${slot}`} onClick={() => {
                  setDraft({ slot, endsAt: taipeiDateTimeInput(endsAt) });
                  slotInput.current?.focus();
                  announce(`已載入 ${slot}，尚未儲存。`);
                }}>編輯議程時段</button> : null}
              {status === 'scheduled' || status === 'confirmed' ? <button className="button tonal compact" type="button" disabled={!writable || !preparing}
                aria-label={`取消議程時段 ${slot}`} onClick={() => submit({ action: 'cancelAgenda', args: { slot } }, '取消議程時段')}>取消議程時段</button> : null}
            </div>,
          ])} />
      </Card>
    </>
  );
}

export function Event() {
  const { state } = useDashboard();
  const [phase, setPhase] = useDraft('phase', Object.hasOwn(phaseNames, state?.phase) ? state.phase : 'before');
  return (
    <div className="view">
      <ActionForm id="phase-form" title="活動階段" action="phase" submitLabel="套用活動階段"
        tools={<span className="chip secondary">目前：{nameOf(phaseNames, state?.phase)}</span>}>
        <ChoiceGroup name="phase" label="切換至" choices={phaseNames} value={phase} onChange={setPhase} />
        <p className="hint">結束活動前會再次確認。</p>
      </ActionForm>
      <HeatPanel heat={state?.heat} />
      <AgendaSettings />
      <RewardsForm />
      <RewardDeliveryHistory />
      <EventControls />
      <ParameterForm />
      <CloseoutReport closeout={state?.closeout} />
    </div>
  );
}

const remoteAudiences = {
  all: '所有已報到玩家', present: '近 60 分鐘有遊戲操作的已報到玩家', hashtag: '指定公開標籤', player: '單一玩家', list: '玩家 ID 名單',
};

function audienceLabel({ kind, value }) {
  const label = remoteAudiences[kind];
  if (kind === 'list') return `${label}（${number(value.length)} 個 ID）`;
  return value ? `${label}：${value}` : label;
}

function audienceIds(text) {
  const ids = new Set();
  let first = true;
  for (const cell of text.split(/[,\r\n]/u)) {
    const value = cell.trim().replace(/^"([^"]*)"$/u, '$1').trim();
    if (!value) continue;
    if (!first || value.toLowerCase() !== 'player_id') ids.add(value);
    first = false;
  }
  return [...ids].sort();
}

function RewardsForm({ playerId }) {
  const { state, busy, submit } = useDashboard();
  const [draft, setDraft] = useDraft(playerId ? `remote-packs:player:${playerId}` : 'remote-packs:event', {
    deliveryId: '', amount: '1', reason: '', message: '', kind: playerId ? 'player' : 'all', audienceValue: '', review: null,
  });
  const patch = (key, value) => setDraft({ ...draft, [key]: value, review: null });
  const { kind, review } = draft;
  const active = state?.phase === 'active';
  const deliveryId = draft.deliveryId.trim();
  const used = deliveryId ? state?.remoteDeliveries?.find((delivery) => delivery.deliveryId === deliveryId) : null;
  function preview(form, send) {
    const { elements } = form;
    let audience = playerId ? { kind: 'player', value: playerId } : { kind };
    if (!playerId && (kind === 'list' || kind === 'hashtag' || kind === 'player')) {
      const field = elements.audienceValue;
      const value = kind === 'list' ? audienceIds(field.value) : field.value.trim();
      if (!value.length) {
        field.setCustomValidity(kind === 'list' ? '請輸入至少一個玩家 ID。' : '請填入發送對象。');
        field.reportValidity();
        return;
      }
      audience = { kind, value };
    }
    const args = {
      deliveryId: elements.deliveryId.value.trim(),
      amount: elements.amount.valueAsNumber,
      reason: elements.reason.value.trim(), message: elements.message.value.trim(),
      audience,
    };
    send({ action: 'previewRemotePacks', args }, '遠端卡包預覽', { onResult: (result) => {
      setDraft({ ...draft, review: result?.remotePreview ? { args, preview: result.remotePreview } : null });
    } });
  }
  function confirm() {
    const { args, preview } = review;
    submit({ action: 'remotePacks', args: { ...args, revision: preview.revision } }, '遠端卡包投遞', {
      confirmation: {
        title: '確認發送遠端卡包？',
        detail: `投遞 ${args.deliveryId} · ${audienceLabel(args.audience)}。${number(preview.recipients)} 人，每人 ${number(args.amount)} 包，共 ${number(preview.totalPacks)} 包。排除停用或移除 ${number(preview.disabled)} 人、未報到 ${number(preview.uncheckedIn)} 人。原因：${args.reason}。玩家通知：${args.message}`,
        submit: '發送卡包',
      },
      onResult: () => setDraft({ ...draft, review: null }),
    });
  }
  function audienceChanged(event) {
    event.target.setCustomValidity('');
    patch('audienceValue', event.target.value);
  }
  return (
    <ActionForm id="rewards-form" title="遠端卡包獎勵" action={busy === 'remotePacks' ? 'remotePacks' : 'previewRemotePacks'}
      submitLabel="預覽遠端卡包" submitDisabled={!active || Boolean(used)} submitForm={preview}
      afterSubmit={review && !used ? <section className="reward-review" aria-labelledby="reward-preview-heading">
        <h3 id="reward-preview-heading">預覽結果：{audienceLabel(review.args.audience)}</h3>
        <dl className="stats">
          <div><dt>收件人數</dt><dd>{number(review.preview.recipients)}</dd></div>
          <div><dt>卡包總數</dt><dd>{number(review.preview.totalPacks)}</dd></div>
          <div><dt>已停用或移除</dt><dd>{number(review.preview.disabled)}</dd></div>
          <div><dt>未報到而排除</dt><dd>{number(review.preview.uncheckedIn)}</dd></div>
        </dl>
        <p className="hint">{review.preview.recipients ? '尚未發送。修改任何欄位後，須重新預覽。' : '沒有符合條件的收件者，無法發送。'}</p>
        <button type="button" className="button filled" disabled={!active || !review.preview.recipients} onClick={confirm}>確認遠端卡包發送</button>
      </section> : null}>
      <p className="hint">活動進行中才可預覽與發送。除單一玩家外，只會發給啟用且已報到的帳號。</p>
      <Field id="delivery-id" label="投遞識別碼（必填）" help="請為每次投遞使用唯一識別碼，避免重複發送。">
        <input id="delivery-id" name="deliveryId" required maxLength={120} aria-describedby="delivery-id-help" value={draft.deliveryId}
          onChange={(event) => patch('deliveryId', event.target.value)} {...identifierProps} />
      </Field>
      {used ? <p className="hint">此投遞識別碼已使用（已發送 {number(used.recipients)} 人、{number(used.totalPacks)} 包）。請查看投遞紀錄或使用新的識別碼。</p> : null}
      <NumberField id="reward-amount" name="amount" label="每人卡包數（必填，1–10,000）" min={1} max={10000} value={draft.amount} onChange={(event) => patch('amount', event.target.value)} />
      <Field id="reward-reason" label="發送原因（必填）" help="最多 200 字，記錄於管理端。">
        <input id="reward-reason" name="reason" required maxLength={200} aria-describedby="reward-reason-help" value={draft.reason} onChange={(event) => patch('reason', event.target.value)} />
      </Field>
      <Field id="reward-message" label="玩家通知訊息（必填）" help="最多 240 字，以純文字顯示在 App 內。">
        <textarea id="reward-message" name="message" rows={2} required maxLength={240} aria-describedby="reward-message-help"
          value={draft.message} onChange={(event) => patch('message', event.target.value)} />
      </Field>
      {playerId ? <p>發送對象：單一玩家 <code>{playerId}</code></p> :
        <ChoiceGroup name="audience" label="發送對象" choices={remoteAudiences} value={kind} onChange={(value) => {
          setDraft({ ...draft, kind: value, audienceValue: '', review: null });
        }} />}
      {!playerId && kind === 'list' ? <Field id="reward-audience-list" label="玩家 ID 名單（必填）"
        help="貼上換行或逗號分隔的玩家 ID；支援單欄 CSV（可含 player_id 欄名）。重複 ID 只計一次，未知 ID 會拒絕整批。">
        <textarea id="reward-audience-list" name="audienceValue" rows={4} required maxLength={64000} aria-describedby="reward-audience-list-help"
          value={draft.audienceValue} onChange={audienceChanged} {...identifierProps} />
      </Field> : null}
      {!playerId && (kind === 'hashtag' || kind === 'player') ?
        <Field id={`reward-audience-${kind}`} key={kind} label={kind === 'hashtag' ? '公開標籤（不含 #，必填）' : '玩家 ID（必填）'}>
          <input id={`reward-audience-${kind}`} name="audienceValue" required value={draft.audienceValue} onChange={audienceChanged} {...identifierProps} />
        </Field> : null}
    </ActionForm>
  );
}

function RewardDeliveryHistory({ playerId }) {
  const { state } = useDashboard();
  const all = state?.remoteDeliveries ?? none;
  const deliveries = playerId ? all.filter(({ audience }) => audience.kind === 'player' && audience.value === playerId) : all;
  return (
    <Card title={playerId ? '單一玩家投遞紀錄' : '遠端卡包投遞紀錄'}>
      <DataTable caption={playerId ? '此玩家的單一對象投遞回執' : '遠端卡包投遞回執'}
        empty={state ? '尚無投遞紀錄。' : unloaded}
        headings={['投遞識別碼', '發送對象', '每人卡包', '實際收件人數', '卡包總數', '發送原因', '玩家通知', '發送時間（台灣）']}
        rows={deliveries.map(({ deliveryId, amount, reason, message, audience, recipients, totalPacks, sentAt }) => [
          deliveryId, deliveryId, audienceLabel(audience), number(amount), number(recipients), number(totalPacks),
          <div className="delivery-copy">{reason}</div>, <div className="delivery-copy">{message}</div>, <time dateTime={sentAt}>{time(sentAt)}</time>,
        ]).reverse()} />
    </Card>
  );
}

function PhotoForm({ playerId }) {
  return (
    <ActionForm id="photo-form" title="合照任務" action="photo" submitLabel="確認合照完成">
      <input type="hidden" name="playerId" value={playerId} />
    </ActionForm>
  );
}

function BoothForm({ playerId }) {
  const { state } = useDashboard();
  const taskBooths = state?.booths?.filter(({ hasTask }) => hasTask) ?? none;
  return (
    <ActionForm id="booth-form" title="攤位任務" action="boothComplete" submitLabel="確認攤位任務完成" submitDisabled={!taskBooths.length}>
      <input type="hidden" name="playerId" value={playerId} />
      <Field id="booth-id" label="攤位">
        <select id="booth-id" name="boothId" defaultValue="" required>
          <option value="" disabled>選擇攤位</option>
          {taskBooths.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
      </Field>
    </ActionForm>
  );
}

function RoleForm({ player }) {
  const { state } = useDashboard();
  const [draft, setDraft] = useState(null);
  const role = draft ?? { role: Object.hasOwn(roleNames, player.role) ? player.role : 'user', boothId: player.boothId ?? '' };
  const needsBooth = role.role === 'booth';
  return (
    <ActionForm id="role-form" title="NFC 掃描角色與權限" action="role" submitLabel="套用掃描角色">
      <input type="hidden" name="playerId" value={player.id} />
      <ChoiceGroup name="role" label="掃描角色（必填）" choices={roleNames} value={role.role} controls={{ booth: 'role-booth-field' }}
        onChange={(value) => setDraft({ ...role, role: value })} hint="這是 NFC 掃描權限，不是名單角色標籤。切回一般玩家會清除攤位指派。" />
      <div id="role-booth-field" hidden={!needsBooth}>
        <Field id="role-booth-id" label="指派攤位（攤位人員必填）">
          <select id="role-booth-id" name="boothId" disabled={!needsBooth} required={needsBooth} value={role.boothId} onChange={(event) => setDraft({ ...role, boothId: event.target.value })}>
            <option value="">請選擇指派攤位</option>
            {(state?.booths ?? none).map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </Field>
      </div>
    </ActionForm>
  );
}

function RoleLabelControls({ player }) {
  const { writable, submit } = useDashboard();
  return <Card title="名單角色標籤">
    <p className="hint">標籤用於玩家分類與統計，不授予 NFC 掃描或發卡站綁定權限。</p>
    <DataTable caption="此玩家的名單角色標籤" headings={['標籤', '目前狀態', '操作']}
      rows={Object.entries(rosterRoleNames).map(([role, label]) => {
        const enabled = player.roleLabels?.includes(role) ?? false;
        const actionLabel = `${enabled ? '移除' : '加入'}${label}標籤`;
        return [role, label,
          <span className={`chip ${enabled ? 'positive' : 'secondary'}`}>{enabled ? '已加入' : '未加入'}</span>,
          <button type="button" className="button outlined compact" disabled={!writable}
            onClick={() => submit({ action: 'setRoleLabel', args: { playerId: player.id, role, enabled: !enabled } }, actionLabel)}>
            {actionLabel}
          </button>];
      })} />
  </Card>;
}

function rosterLabels(player) {
  return player.roleLabels?.map((key) => nameOf(rosterRoleNames, key)).join('、') || '—';
}

function StationBinderForm({ player }) {
  const [draft, setDraft] = useState(null);
  return (
    <ActionForm title="發卡站綁定權限" action="setStationBinder" submitLabel="儲存綁定權限">
      <input type="hidden" name="playerId" value={player.id} />
      <p className="hint">目前：{player.canBindStations ? '已授權' : '未授權'}。只有工作人員可取得這項權限。</p>
      <div className="check-field">
        <input id="station-binder-enabled" name="enabled" type="checkbox" checked={draft ?? Boolean(player.canBindStations)}
          onChange={(event) => setDraft(event.target.checked)} />
        <label htmlFor="station-binder-enabled">可綁定發卡站 NFC 標籤</label>
      </div>
    </ActionForm>
  );
}

function BadgeForm({ player }) {
  const [uid, setUid] = useState('');
  return (
    <ActionForm id="badge-form" title="玩家 NFC 名牌" action="replaceBadge" submitLabel="儲存名牌綁定">
      <input type="hidden" name="playerId" value={player.id} />
      <p>目前標籤 ID：{player.badgeUid ?? '—'}{player.badgeUid && <> <UnbindButton uid={player.badgeUid} playerId={player.id} /></>}</p>
      <input type="hidden" name="expectedUid" value={player.badgeUid ?? ''} />
      <Field id="badge-uid" label="新標籤 ID（14 個十六進位字元）">
        <input id="badge-uid" name="uid" required maxLength={26}
          pattern={'(?:[0-9A-Fa-f]{2}[ :\\-]?){6}[0-9A-Fa-f]{2}'}
          value={uid} onChange={(event) => setUid(event.target.value)}
          {...identifierProps} />
      </Field>
    </ActionForm>
  );
}

function InventoryForm({ player }) {
  const [draft, setDraft] = useState({ resource: 'coins', direction: 'grant', amount: '1', reason: '' });
  const patch = (key, value) => setDraft({ ...draft, [key]: value });
  const current = inventoryQuantity(player, draft.resource);
  const planet = Object.hasOwn(planetNames, draft.resource);
  const revoking = draft.direction === 'revoke';
  return (
    <ActionForm id="inventory-form" title="玩家資源" action="adjustInventory" submitLabel={revoking ? '收回資源' : '發放資源'}
      submitDisabled={current == null || (revoking && current === 0) || (!revoking && planet && current === 1)}>
      <input type="hidden" name="playerId" value={player.id} />
      <div className="form-grid">
        <Field id="inventory-resource" label="資源">
          <select id="inventory-resource" name="resource" value={draft.resource} onChange={(event) => patch('resource', event.target.value)}>
            {Object.entries(inventoryNames).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            <optgroup label="星球">{Object.entries(planetNames).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</optgroup>
          </select>
        </Field>
        <Field id="inventory-direction" label="操作">
          <select id="inventory-direction" name="direction" value={draft.direction} onChange={(event) => patch('direction', event.target.value)}>
            <option value="grant">發放</option>
            <option value="revoke">收回</option>
          </select>
        </Field>
        {planet ? <input type="hidden" name="amount" value="1" /> :
          <NumberField id="inventory-amount" name="amount" label="數量" min={1}
            max={revoking ? Math.max(1, Math.min(current ?? 0, 10000)) : 10000}
            value={draft.amount} onChange={(event) => patch('amount', event.target.value)} />}
      </div>
      <p>目前持有：{current == null ? '—' : number(current)}</p>
      <input type="hidden" name="expected" value={current ?? ''} />
      <Field id="inventory-reason" label="原因（必填）">
        <input id="inventory-reason" name="reason" required maxLength={200} value={draft.reason} onChange={(event) => patch('reason', event.target.value)} />
      </Field>
    </ActionForm>
  );
}

const rosterPageSize = 25;
const economyStats = [
  ['coins', inventoryNames.coins], ['packs', inventoryNames.packs],
  ['points', inventoryNames.points], ['handTotal', '手牌總數'],
];
const progressStats = [
  ...economyStats,
  ['planets', '星球'], ['friends', '好友'], ['checkpoints', '打卡小石'], ['missions', '完成任務'],
];
const handCards = ['scissors', 'rock', 'paper', 'wild'];
const planetTotal = Object.keys(planetNames).length;
const rosterStats = [
  ...economyStats, ...handCards.map((key) => [key, inventoryNames[key]]),
  ['planets', '星球解鎖'], ['checkpoints', '打卡小石'], ['missions', '完成任務'],
];
const rosterColumns = [['name', '玩家'], ['checkedIn', '報到'], ['role', '掃描角色'], ['roleLabels', '名單角色標籤'], ['accountStatus', '帳號狀態'], ...rosterStats];
const rosterHeadings = rosterColumns.map(([, label]) => label);
const rosterNameOrder = new Intl.Collator('zh-TW', { numeric: true, sensitivity: 'base' });

function progressValue(value, key, player) {
  if (value == null) return '—';
  const total = key === 'planets' ? planetTotal : key === 'missions' ? player.missionTotal : null;
  return total == null ? number(value) : `${number(value)}/${number(total)}`;
}

function rosterValue(player, key) {
  if (key === 'name') return player.name || player.id;
  if (key === 'checkedIn') return Number(Boolean(player.checkedIn));
  if (key === 'role') return nameOf(roleNames, player.role);
  if (key === 'roleLabels') return rosterLabels(player);
  if (key === 'accountStatus') return player.accountStatus == null ? '示範' : nameOf(registryStatusNames, player.accountStatus);
  return inventoryQuantity(player, key);
}

function CheckInStatus({ player }) {
  return <span className={`chip ${player.checkedIn ? 'positive' : 'secondary'}`}>{player.checkedIn ? '已報到' : '未報到'}</span>;
}

function focusHeading(node) { node?.focus(); }

function PlayerWorkspace({ player, close }) {
  const { state } = useDashboard();
  const heading = useId();
  return (
    <div className="view" id="player-workspace" aria-labelledby={heading}>
      <section className="card player-summary" aria-labelledby={heading}>
        <button type="button" className="button outlined" onClick={close}>返回玩家名單</button>
        <h2 id={heading} tabIndex={-1} ref={focusHeading}>{player.name || player.id}</h2>
        <code>{player.id}</code>
        <div className="player-meta"><CheckInStatus player={player} /><span>掃描角色：{nameOf(roleNames, player.role)}</span>
          {player.role === 'booth' ? <span>{state?.booths?.find(({ id }) => id === player.boothId)?.name ?? player.boothId}</span> : null}
        </div>
        <p className="hint">名單角色標籤：{rosterLabels(player)}</p>
        <dl className="stats">{progressStats.map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{progressValue(player[key], key, player)}</dd></div>)}</dl>
        <section className="player-hand" aria-labelledby={`${heading}-hand`}>
          <h3 id={`${heading}-hand`}>手牌明細</h3>
          <dl className="stats">{handCards.map((key) => {
            const quantity = inventoryQuantity(player, key);
            return <div key={key}><dt>{inventoryNames[key]}</dt><dd>{quantity === null ? '—' : number(quantity)}</dd></div>;
          })}</dl>
        </section>
      </section>
      <div className="two-columns"><BadgeForm player={player} /><InventoryForm player={player} /></div>
      <RoleForm player={player} />
      {player.role === 'staff' && <StationBinderForm player={player} />}
      <RoleLabelControls player={player} />
      <PlayerHistory playerId={player.id} />
      <details className="card player-extra">
        <summary>其他玩家獎勵與任務</summary>
        <div className="two-columns"><RewardsForm playerId={player.id} /><div className="view"><PhotoForm playerId={player.id} /><BoothForm playerId={player.id} /></div></div>
        <RewardDeliveryHistory playerId={player.id} />
      </details>
    </div>
  );
}

export function Players() {
  const { state } = useDashboard();
  const [query, setQuery] = useState('');
  const [checkIn, setCheckIn] = useState('');
  const [role, setRole] = useState('');
  const [sort, setSort] = useState({ column: 0, direction: 'ascending' });
  const [page, setPage] = useState(0);
  const [playerId, setPlayerId] = useState(null);
  const focusSearch = useRef(false);
  const players = state?.players ?? none;
  const player = players.find(({ id, accountStatus }) => id === playerId && accountStatus !== 'removed');
  if (player) {
    return <PlayerWorkspace key={player.id} player={player} close={() => {
      focusSearch.current = true;
      setPlayerId(null);
    }} />;
  }

  const term = query.trim().toLowerCase();
  const uid = term.replace(/[ :\-]/g, '');
  const searchingUid = /^[a-f0-9]+$/.test(uid);
  const filtered = players.filter((item) => (
    (!checkIn || Boolean(item.checkedIn) === (checkIn === 'in')) &&
    (!role || item.role === role) &&
    (!term || item.id.toLowerCase().includes(term) || item.name?.toLowerCase().includes(term) ||
      (searchingUid && item.badgeUid?.toLowerCase().includes(uid)))
  ));
  const [sortKey, sortLabel] = rosterColumns[sort.column];
  const multiplier = sort.direction === 'ascending' ? 1 : -1;
  filtered.sort((a, b) => {
    const left = rosterValue(a, sortKey), right = rosterValue(b, sortKey);
    if (left == null && right != null) return 1;
    if (right == null && left != null) return -1;
    const primary = typeof left === 'string' && typeof right === 'string'
      ? rosterNameOrder.compare(left, right)
      : (left ?? 0) - (right ?? 0);
    return primary * multiplier || rosterNameOrder.compare(a.name || a.id, b.name || b.id)
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
  const pageCount = Math.max(1, Math.ceil(filtered.length / rosterPageSize));
  const current = Math.min(page, pageCount - 1);
  const offset = current * rosterPageSize;
  const shown = filtered.slice(offset, offset + rosterPageSize);
  function updateFilter(set, value) { set(value); setPage(0); }
  function sortBy(column) {
    setSort((previous) => ({
      column,
      direction: previous.column === column && previous.direction === 'ascending' ? 'descending' : 'ascending',
    }));
    setPage(0);
  }
  return (
    <div className="view">
      <RegistryImport action="importUsers" title="匯入玩家帳號" label="登入權杖" header="token" />
      <RoleRosterImport />
      <Card title="玩家名單" action={state ? <span className="chip secondary">{number(players.length)} 位玩家</span> : null}>
        <div className="roster-filters" role="search" aria-label="搜尋玩家名單">
          <Field id="player-search" label="搜尋玩家">
            <input id="player-search" type="search" placeholder="姓名、玩家 ID 或標籤 ID" value={query}
              onChange={(event) => updateFilter(setQuery, event.target.value)} {...identifierProps}
              ref={(node) => { if (node && focusSearch.current) { focusSearch.current = false; node.focus(); } }} />
          </Field>
          <Field id="player-checkin-filter" label="報到">
            <select id="player-checkin-filter" value={checkIn} onChange={(event) => updateFilter(setCheckIn, event.target.value)}>
              <option value="">全部</option><option value="in">已報到</option><option value="out">未報到</option>
            </select>
          </Field>
          <Field id="player-role-filter" label="NFC 掃描角色">
            <select id="player-role-filter" value={role} onChange={(event) => updateFilter(setRole, event.target.value)}>
              <option value="">全部</option>
              {Object.entries(roleNames).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </Field>
        </div>
        <div className="roster-results">
          <DataTable caption="玩家搜尋結果" empty={state ? (players.length ? '沒有符合條件的玩家。' : '尚無玩家帳號。') : unloaded}
            headings={rosterHeadings} sort={{ ...sort, onChange: sortBy }}
            rows={shown.map((item) => [item.id,
              item.accountStatus === 'removed'
                ? <div><strong>{item.name || item.id}</strong><div><code>{item.id}</code></div></div>
                : <button type="button" className="roster-player" onClick={() => setPlayerId(item.id)}>
                  <strong>{item.name || item.id}</strong><small>{item.badgeUid ?? (item.name !== item.id ? item.id : '')}</small>
                </button>,
              <CheckInStatus player={item} />, nameOf(roleNames, item.role), rosterLabels(item),
              <div className="registry-actions">
                <RegistryStatus status={item.accountStatus} />
                <RegistryStatusButtons action="setUserStatus" id={item.id} expectedStatus={item.accountStatus} />
              </div>,
              ...rosterStats.map(([key]) => progressValue(rosterValue(item, key), key, item))])} />
        </div>
        {state ? <nav className="roster-pages" aria-label="玩家名單分頁">
          <span role="status"><span className="sr-only">{sortLabel}，{sort.direction === 'ascending' ? '升冪' : '降冪'}，</span>{filtered.length ? `${number(offset + 1)}–${number(offset + shown.length)} / ${number(filtered.length)}` : '0 位玩家'}</span>
          <button type="button" className="button outlined" disabled={current === 0} onClick={() => setPage(current - 1)}>上一頁</button>
          <button type="button" className="button outlined" disabled={current + 1 >= pageCount} onClick={() => setPage(current + 1)}>下一頁</button>
        </nav> : null}
      </Card>
      <details className="card player-extra"><summary>全體卡包獎勵</summary><RewardsForm playerId="all" /></details>
    </div>
  );
}

export function NfcTags() {
  const { state } = useDashboard();
  return (
    <div className="view">
      <RegistryImport action="importNfcTags" title="匯入 NFC 標籤" label="NFC 標籤 ID" header="uid" />
      <Card title="NFC 標籤清單">
        <DataTable caption="已登錄的 NFC 標籤與綁定" empty={state ? '尚無已登錄的 NFC 標籤。' : unloaded}
          headings={['標籤 ID', '狀態', '目前綁定', '操作']}
          rows={(state?.nfcTags ?? none).map(({ uid, status, binding }) => [uid, <code>{uid}</code>,
            <RegistryStatus status={status} />, bindingLabel(binding),
            <RegistryStatusButtons action="setNfcStatus" id={uid} expectedStatus={status} />])} />
      </Card>
    </div>
  );
}

function UnbindButton({ uid, target, playerId }) {
  const { submit, writable, busy } = useDashboard();
  const action = playerId ? 'unbindBadge' : 'unbindTag';
  return <button type="button" className="button tonal compact" disabled={!writable || Boolean(busy)}
    aria-label={`解除綁定 ${uid}`} onClick={() => submit({
      action, args: playerId ? { uid, playerId } : { uid, target },
    }, '解除綁定')}>解除綁定</button>;
}

function BoundTags({ uids, target }) {
  if (!uids?.length) return '—';
  return uids.map(uid => <div key={uid}><code>{uid}</code> <UnbindButton uid={uid} target={target} /></div>);
}

function TagUidField({ id }) {
  return (
    <Field id={id} label="標籤 ID（14 個十六進位字元）">
      <input id={id} name="uid" required maxLength={26}
        pattern={'(?:[0-9A-Fa-f]{2}[ :\\-]?){6}[0-9A-Fa-f]{2}'} {...identifierProps} />
    </Field>
  );
}

export function Stations() {
  const { state, writable, announce, submit } = useDashboard();
  const [draft, setDraft] = useDraft('station', defaultStation);
  const nameInput = useRef(null);
  const stationIdInput = useRef(null);
  const patch = (key, value) => setDraft({ ...draft, [key]: value });
  const edit = (station) => {
    setDraft({ ...station, stationId: station.id, expectedRemaining: station.remaining,
      remaining: station.remaining ?? '', opensAt: taipeiDateTimeInput(station.opensAt), closesAt: taipeiDateTimeInput(station.closesAt) });
    nameInput.current?.focus();
    announce(`已載入 ${station.name}，尚未儲存。`);
  };
  return (
    <div className="view">
      <Card title="發卡站狀態">
        <p className="hint">庫存為全站共用；領取人數為各站不重複的成功領取玩家。</p>
        <DataTable caption="發卡站庫存與領取規則" empty={state ? '尚無發卡站。' : unloaded}
          headings={['發卡站', 'ID', '標籤 ID', '每次卡包', '每人上限', '庫存', '領取人數', '發出包數', '開放時段（台灣）', '最近掃描', '狀態', '操作']}
          rows={(state?.stations ?? none).map((station) => [station.id, station.name, station.id, <BoundTags uids={station.boundUids} target={station.id} />, number(station.packs), number(station.limit),
            station.stockUnknown ? '庫存不明' : number(station.remaining), number(station.recipients),
            station.packsGranted == null ? '不明' : number(station.packsGranted),
            `${station.opensAt ? time(station.opensAt) : '不限'} ～ ${station.closesAt ? time(station.closesAt) : '不限'}`,
            <TaipeiTime value={station.lastScan} />,
            <span className={`chip ${station.isOpen ? 'positive' : 'secondary'}`}>{station.isOpen ? '開放' : '關閉'}</span>,
            <div className="registry-actions">
              <button className="button tonal compact" type="button" disabled={!writable} aria-label={`編輯發卡站 ${station.id}`} onClick={() => edit(station)}>編輯</button>
              <button className="button outlined compact" type="button" disabled={!writable} aria-label={`移除發卡站 ${station.id}`}
                onClick={() => submit({ action: 'removeStation', args: { stationId: station.id } }, '移除發卡站')}>移除</button>
            </div>])} />
      </Card>
      <ActionForm id="station-form" title="建立或更新發卡站" action="station" submitLabel="儲存發卡站"
        tools={<button type="button" className="button tonal" disabled={!writable} onClick={() => {
          setDraft(defaultStation);
          stationIdInput.current?.focus();
        }}>建立新站</button>}>
        <input type="hidden" name="expectedRemaining" value={draft.expectedRemaining ?? ''} />
        <div className="form-grid station-fields">
          <Field id="station-id" label="發卡站 ID（必填）" help="station- 開頭，後接 1–40 個英文字母、數字或連字號。請從清單載入要編輯的站。">
            <input ref={stationIdInput} id="station-id" name="stationId" readOnly={Boolean(draft.id)} value={draft.stationId} onChange={(event) => patch('stationId', event.target.value)}
              required pattern={String.raw`station-[a-zA-Z0-9\-]{1,40}`} maxLength={48} aria-describedby="station-id-help" {...identifierProps} />
          </Field>
          <Field id="station-name" label="站名（必填）">
            <input ref={nameInput} id="station-name" name="name" maxLength={120} value={draft.name} onChange={(event) => patch('name', event.target.value)} required />
          </Field>
          {[
            ['packs', '每次卡包數（1–100）', 1, 100], ['limit', '每人領取上限（1–100）', 1, 100], ['remaining', '剩餘庫存（0–100,000）', 0, 100000],
          ].map(([name, label, min, max]) => <NumberField key={name} id={`station-${name}`} name={name} label={label} min={min} max={max}
            value={draft[name]} onChange={(event) => patch(name, event.target.value)} />)}
          {[['opensAt', '開放時間'], ['closesAt', '關閉時間']].map(([key, label]) => (
            <Field key={key} id={`station-${key}`} label={`${label}（台灣時間）`} help="留空表示不限。">
              <input id={`station-${key}`} name={key} type="datetime-local" step="0.001" value={draft[key]} aria-describedby={`station-${key}-help`}
                onChange={(event) => patch(key, event.target.value)} />
            </Field>
          ))}
          <div className="check-field"><input id="station-open" name="open" type="checkbox" checked={draft.open} onChange={(event) => patch('open', event.target.checked)} /><label htmlFor="station-open">開放領取</label></div>
        </div>
      </ActionForm>
      <ActionForm id="station-tag-form" title="綁定發卡站 NFC 標籤" action="bindStationTag" submitLabel="綁定 NFC 標籤">
        <div className="form-grid station-fields">
          <Field id="station-tag-target" label="發卡站（必填）">
            <select id="station-tag-target" name="stationId" defaultValue="" required>
              <option value="" disabled>選擇發卡站</option>
              {(state?.stations ?? none).map(({ id, name }) => <option key={id} value={id}>{name}（{id}）</option>)}
            </select>
          </Field>
          <TagUidField id="station-tag-uid" />
        </div>
      </ActionForm>
    </div>
  );
}

export function Checkpoints() {
  const { state, writable, submit } = useDashboard();
  return (
    <div className="view">
      <Card title="掃描狀態">
        {state?.insights ? <p className="hint">每位玩家平均收集 {decimal(state.insights.checkpointMean)} 顆。掃描率為掃描過此打卡點的玩家占已報到玩家的比例。</p> : null}
        <DataTable caption="打卡小石實際掃描狀態" empty={state ? '尚無打卡資料。' : unloaded}
          headings={['編號', '區域', '標籤 ID', '掃描次數', '掃描人數', '成功收集人數', '掃描率', '首次掃描（台灣）', '最近掃描（台灣）', '掃描狀態', '操作']}
          rows={(state?.checkpoints ?? none).map((checkpoint) => [checkpoint.number, checkpoint.number, checkpoint.area, <BoundTags uids={checkpoint.boundUids} target={`checkpoint-${checkpoint.number}`} />, number(checkpoint.scans),
            checkpoint.uniqueScanners == null ? '—' : number(checkpoint.uniqueScanners), number(checkpoint.collectedPlayers), percentage(checkpoint.collectionRate),
            <TaipeiTime value={checkpoint.firstScan} />, <TaipeiTime value={checkpoint.lastScan} />,
            state.phase === 'active' && checkpoint.unswept ? <span className="chip warning"><Icon name="alert" />至少 60 分鐘未掃描</span> : '—',
            <button type="button" className="button outlined compact" disabled={!writable} aria-label={`移除打卡小石 ${checkpoint.number}`}
              onClick={() => submit({ action: 'removeCheckpoint', args: { checkpointNumber: checkpoint.number } }, '移除打卡小石')}>移除</button>])} />
      </Card>
      <ActionForm id="checkpoint-form" title="新增打卡小石" action="addCheckpoint" submitLabel="新增打卡小石">
        <div className="form-grid">
          <NumberField id="checkpoint-number" name="checkpointNumber" label="編號（1–9999）" min={1} max={9999} />
          <Field id="checkpoint-area" label="區域（必填）">
            <input id="checkpoint-area" name="area" maxLength={80} required />
          </Field>
        </div>
      </ActionForm>
      <ActionForm id="checkpoint-tag-form" title="綁定打卡小石 NFC 標籤" action="bindCheckpointTag" submitLabel="綁定 NFC 標籤">
        <div className="form-grid station-fields">
          <Field id="checkpoint-tag-target" label="打卡小石（必填）">
            <select id="checkpoint-tag-target" name="checkpointNumber" defaultValue="" required>
              <option value="" disabled>選擇打卡小石</option>
              {(state?.checkpoints ?? none).map(({ number, area }) => <option key={number} value={number}>{number} · {area}</option>)}
            </select>
          </Field>
          <TagUidField id="checkpoint-tag-uid" />
        </div>
      </ActionForm>
    </div>
  );
}

const gameplayMetrics = { points: '對戰積分', friends: '好友數', planets: '星球數', checkpoints: '打卡小石數', missions: '完成任務數' };

export function Rankings() {
  const { state } = useDashboard();
  const [metric, setMetric] = useState('points');
  const entries = gameplayRanking(state, metric);
  const label = gameplayMetrics[metric];
  const final = state?.finalRankings != null;
  let rank = 0;
  return (
    <Card title={final ? '活動結算名次' : '即時遊戲名次'}>
      <div className="view">
        <ChoiceGroup name="rank-metric" label="排名項目" choices={gameplayMetrics} value={metric} onChange={setMetric} />
        <p className="hint">{final ? '顯示活動結束當下的排名，與玩家 App 結算一致。' : '只列出已啟用且已報到的玩家。'}成績相同者並列。</p>
        <DataTable caption={`${label}排行榜`} empty={state ? '尚無符合資格的玩家。' : unloaded}
          headings={['玩家', '名次', label, '玩家 ID']}
          rows={entries.map(({ id, name, value }, index) => {
            if (entries[index - 1]?.value !== value) rank = index + 1;
            return [id, name, number(rank), number(value), id];
          })} />
      </div>
    </Card>
  );
}

export function HallOfShame() {
  const { state } = useDashboard();
  return (
    <Card title="會眾名牌補發排行榜">
      <p className="hint">只統計會眾更換已綁定名牌的次數，首次綁定不計。同次數並列，不列入工作人員、講者或攤位人員。</p>
      <DataTable caption="按名牌補發次數由多至少排序" empty={state ? '尚無會眾名牌補發紀錄。' : unloaded}
        headings={['會眾', '名次', '補發次數', '玩家 ID']}
        rows={(state?.badgeReissueRanking ?? none).map(({ playerId, name, rank, reissues }) => [
          playerId, name, number(rank), number(reissues), playerId,
        ])} />
    </Card>
  );
}

export function Audit() {
  const { state } = useDashboard();
  return (
    <Card title="管理操作" action={<span className="chip secondary">最新在前</span>}>
      <DataTable caption="後端保存的管理操作紀錄" empty={state ? '尚無操作紀錄。' : unloaded}
        headings={['時間（台灣）', '操作帳號', '操作', '對象', '細節']}
        rows={(state?.audit ?? none).map((entry, index, entries) => [`${entry.at}:${entries.length - index}`, <TaipeiTime value={entry.at} />, entry.actor, entry.action, entry.playerId || '全域',
          <code>{typeof entry.detail === 'object' ? JSON.stringify(entry.detail) : entry.detail}</code>])} />
    </Card>
  );
}
