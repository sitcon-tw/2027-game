export const phaseNames = { before: '活動前', active: '進行中', ended: '已結束' };
export const roleNames = { user: '一般玩家', staff: '工作人員', booth: '攤位人員' };
export const rosterRoleNames = { attendee: '會眾', staff: '工作人員', speaker: '講者' };
export const registryStatusNames = { active: '啟用', disabled: '停用', removed: '已移除' };
const bindingNames = { player: '玩家', station: '發卡站', checkpoint: '打卡小石', booth: '攤位' };
export const inventoryNames = {
  coins: '金幣', points: '對戰積分', packs: '卡包', peekCards: '透視卡', hintCredits: '提示次數',
  scissors: '剪刀卡', rock: '石頭卡', paper: '布卡', wild: '萬用卡',
};
const cardOrder = ['scissors', 'rock', 'paper', 'wild'];
export const planetNames = Object.fromEntries(
  ['太陽', '地球', '水星', '火星', '土星', '月球'].flatMap((series, group) =>
    ['綠', '粉', '橘', '黃', '淺藍', '深藍', '紫'].map((color, index) =>
      [`planet:${group * 7 + index}`, `${series} · ${color}`])),
);

export function inventoryQuantity(player, resource) {
  if (!player) return null;
  if (Object.hasOwn(planetNames, resource)) {
    return Array.isArray(player.ownedPlanets) ? Number(player.ownedPlanets.includes(Number(resource.slice(7)))) : null;
  }
  const index = cardOrder.indexOf(resource);
  return (index === -1 ? player[resource] : player.hand?.[index]) ?? null;
}
export const parameters = [
  ['randomEggPrice', '隨機蛋價格', 1, 3600],
  ['seriesEggPrice', '星球蛋價格', 1, 3600],
  ['hintThreshold', '打卡提示門檻', 1, 3600],
  ['missionCoins', '每項任務金幣', 0, 3600],
  ['agendaPacks', '每次議程卡包', 1, 3],
  ['battleWinCoins', '對戰勝利金幣', 0, 3600],
  ['battleDrawCoins', '對戰平手金幣', 0, 3600],
  ['battleCooldownSeconds', '對戰冷卻秒數', 1, 3600],
  ['battleLossCoins', '對戰落敗金幣', 0, 3600],
  ['inviteSeconds', '回掃邀請秒數', 1, 3600],
  ['roundSeconds', '每回合出牌秒數', 1, 3600],
  ['missionCount', '每位玩家的標籤任務數', 2, 6, 2],
  ['missionTarget', '每題需要的好友人數', 1, 25],
  ['postcardThreshold', '明信片所需打卡數', 1, 42],
  ['tagMin', '各類公開標籤下限', 1, 3],
  ['tagMax', '各類公開標籤上限', 1, 3],
  ['seriesWildCards', '完整系列萬用卡', 0, 6],
  ['seriesPeekCards', '完整系列透視卡', 0, 6],
  ['earlyPlanets', '早鳥隨機星球', 0, 42],
  ['earlyPacks', '早鳥卡包', 0, 100],
];

const numberFormat = new Intl.NumberFormat('zh-TW');
const timeFormat = new Intl.DateTimeFormat('zh-TW', { dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23', timeZone: 'Asia/Taipei' });
const taipeiInputFormat = new Intl.DateTimeFormat('en-CA', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23', timeZone: 'Asia/Taipei',
});
export const count = (value) => Array.isArray(value) ? value.length : typeof value === 'number' ? value : 0;
export const number = (value) => numberFormat.format(count(value));
export const nameOf = (names, value) => Object.hasOwn(names, value) ? names[value] : value ?? '—';
export const bindingLabel = (binding) => binding ? `${nameOf(bindingNames, binding.kind)} ${binding.target}` : '未綁定';

export function gameplayRanking(state, metric) {
  if (state?.finalRankings) return state.finalRankings[metric] ?? [];
  const entries = [];
  for (const player of state?.players ?? []) {
    if (player.accountStatus === 'active' && player.checkedIn) {
      entries.push({ id: player.id, name: player.name, value: player[metric] });
    }
  }
  return entries.sort((a, b) => b.value - a.value || a.id.localeCompare(b.id));
}

export function time(value) {
  if (!value) return '尚無紀錄';
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? String(value) : timeFormat.format(date);
}

export function taipeiDateTimeInput(value) {
  if (!value) return '';
  const fields = Object.fromEntries(taipeiInputFormat.formatToParts(new Date(value)).map(({ type, value }) => [type, value]));
  return `${fields.year}-${fields.month}-${fields.day}T${fields.hour}:${fields.minute}:${fields.second}.${fields.fractionalSecond}`;
}

export function taipeiOffsetDateTime(value) {
  return value ? `${value.length === 16 ? `${value}:00` : value}+08:00` : null;
}

const numericFields = new Set(['amount', 'expected', 'packs', 'limit', 'remaining', 'checkpointNumber', ...parameters.map(([name]) => name)]);

export function actionPayload(action, form) {
  const args = {};
  for (const [key, value] of new FormData(form)) {
    args[key] = numericFields.has(key) ? Number(value) : value.trim();
  }
  if (action === 'role' && args.role !== 'booth') delete args.boothId;
  if (action === 'station') {
    args.open = form.elements.open.checked;
    args.expectedRemaining = args.expectedRemaining === '' ? null : Number(args.expectedRemaining);
    args.opensAt = taipeiOffsetDateTime(args.opensAt);
    args.closesAt = taipeiOffsetDateTime(args.closesAt);
  }
  if (action === 'scheduleAgenda') args.endsAt = taipeiOffsetDateTime(args.endsAt);
  if (action === 'eventControls') {
    args.battlesOpen = form.elements.battlesOpen.checked;
    args.shopOpen = form.elements.shopOpen.checked;
  }
  if (action === 'setStationBinder') args.enabled = form.elements.enabled.checked;
  if (action === 'booth' || action === 'addBooth') args.hasTask = form.elements.hasTask.checked;
  if (action === 'adjustInventory') {
    args.delta = args.direction === 'revoke' ? -args.amount : args.amount;
    delete args.amount;
    delete args.direction;
  }
  return { action, args };
}

export function confirmationFor({ action, args }, state) {
  if (action === 'importRoleRoster') {
    return {
      title: '確認匯入角色名單？',
      detail: `為名單中已登錄的玩家加入「${nameOf(rosterRoleNames, args.role)}」標籤。此操作不會建立帳號，也不會授予 NFC 掃描權限。`,
      submit: '確認匯入角色名單',
    };
  }
  if (action === 'station' && args.expectedRemaining !== args.remaining) {
    return {
      title: '確認設定發卡站庫存？',
      detail: `${args.stationId}：${args.expectedRemaining ?? '新站或庫存不明'} → ${number(args.remaining)} 包。`,
      submit: '確認儲存庫存',
    };
  }
  if (action === 'setStationBinder' && args.enabled) {
    return { title: '確認授予發卡站綁定權限？', detail: `${args.playerId} 可用工作人員模式綁定已登錄的標籤。`, submit: '確認授權' };
  }
  if (action === 'eventControls' && state?.phase === 'active' &&
      state.eventControls?.battlesOpen && !args.battlesOpen) {
    return {
      title: '確認關閉對戰？',
      detail: '尚未回掃的對戰邀請會取消，不會消耗卡牌。已開始的對戰會正常結算。',
      submit: '關閉對戰',
    };
  }
  if (action === 'removeStation' || action === 'removeCheckpoint') {
    const removingStation = action === 'removeStation';
    const label = removingStation ? '發卡站' : '打卡小石';
    const item = removingStation ? state?.stations.find(item => item.id === args.stationId)
      : state?.checkpoints?.find(item => item.number === args.checkpointNumber);
    const id = removingStation ? args.stationId : args.checkpointNumber;
    const name = removingStation ? item?.name : item?.area;
    const bindings = item?.boundUids?.join('、');
    return {
      title: `確認移除${label}？`,
      detail: `${name ? `${name}（${id}）` : id}。${bindings ? `會解除 NFC 綁定：${bindings}。` : ''}不會收回已領取的獎勵。`,
      submit: `確認移除${label}`,
    };
  }
  if (action === 'removeBooth') {
    const booth = state?.booths?.find(({ id }) => id === args.boothId);
    const id = args.boothId;
    return {
      title: '確認移除攤位？',
      detail: `${booth ? `${booth.name}（${id}）` : id}。移除會解除所有 NFC 標籤綁定，指派人員將改回一般玩家。已記錄的造訪、完成進度與獎勵不會清除。`,
      submit: '確認移除攤位',
    };
  }
  if ((action === 'setUserStatus' || action === 'setNfcStatus') && args.status !== 'active') {
    const user = action === 'setUserStatus';
    const removed = args.status === 'removed';
    const id = user ? args.playerId : args.uid;
    const badge = user ? state?.players.find((player) => player.id === id)?.badgeUid : null;
    const binding = user ? (badge ? `名牌 ${badge}` : '未綁定')
      : bindingLabel(state?.nfcTags?.find((tag) => tag.uid === id)?.binding);
    const subject = user ? '玩家帳號' : 'NFC 標籤';
    const verb = removed ? '永久移除' : '停用';
    const impact = removed ? '會解除現有綁定，且無法重新啟用；不會收回已領取的獎勵。' : '保留現有綁定。';
    return {
      title: `確認${verb}${subject}？`,
      detail: `${id} · 目前狀態：${nameOf(registryStatusNames, args.expectedStatus)}；目前綁定：${binding}。${user ? '登入工作階段將立即失效。' : '此標籤將無法掃描或用於新綁定。'}${impact}`,
      submit: `確認${verb}`,
    };
  }
  if (action === 'unbindBadge' || action === 'unbindTag') {
    const target = args.playerId ?? args.target;
    return {
      title: '確認解除綁定？',
      detail: `${target} · ${args.uid}。不會清除玩家進度或已領取的獎勵。`,
      submit: '確認解除綁定',
    };
  }
  if (action === 'bindBoothTag') {
    return { title: '確認綁定攤位標籤？', detail: `${args.boothId} · ${args.uid}`, submit: '確認綁定' };
  }
  if (action === 'adjustInventory') {
    const player = state?.players.find(({ id }) => id === args.playerId);
    const label = inventoryNames[args.resource] ?? planetNames[args.resource];
    const submit = args.delta < 0 ? '收回' : '發放';
    return {
      title: `確認${submit}？`,
      detail: `${player?.name || args.playerId}（${args.playerId}）· ${label}：${number(args.expected)} → ${number(args.expected + args.delta)}；原因：${args.reason}`,
      submit: `確認${submit}`,
    };
  }
  if (action === 'replaceBadge') {
    const player = state?.players.find(({ id }) => id === args.playerId);
    const uid = args.uid.replace(/[ :\-]/g, '').toUpperCase();
    return {
      title: '確認名牌綁定？',
      detail: `${player?.name || args.playerId}（${args.playerId}）：${args.expectedUid || '未綁定'} → ${uid}`,
      submit: '確認綁定',
    };
  }
  if (action === 'phase' && args.phase === 'ended') {
    return { title: '結束測試活動？', detail: '此變更會影響所有玩家的活動操作，不會刪除資料。', submit: '結束活動' };
  }
  if (action === 'confirmAgenda') {
    return {
      title: '確認議程發包？',
      detail: `時段 ${args.slot} · ${time(args.endsAt)}（台灣時間）。活動進行中到期時，向所有啟用且已報到的玩家發送，每人 ${number(args.packs)} 包。活動進行中逾時確認會立即補發。`,
      submit: '確認發包',
    };
  }
  if (action === 'cancelAgenda') {
    return {
      title: '取消這個議程時段？',
      detail: `${args.slot} 不會再依目前排程發包。取消後可修改或重新確認，已發送的卡包不會收回。`,
      submit: '取消時段',
    };
  }
}
