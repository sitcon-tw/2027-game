import { useState } from 'react';
import { useDashboard } from './dashboard.jsx';
import { number } from './game.js';
import { TaipeiTime } from './organizer-reports.jsx';
import { Card, DataTable } from './ui.jsx';

const title = '玩家遊戲歷程';
const limit = 50;
const newest = [null];
const delta = new Intl.NumberFormat('zh-TW', { signDisplay: 'exceptZero' });
const kinds = {
  'badge.bind': '綁定名牌', 'badge.replace': '更換名牌', 'badge.remove': '解除名牌綁定', 'checkin': '完成報到',
  'profile.edit': '編輯個人資料', 'appearance.edit': '更換名片外觀', 'scan.self': '掃描自己的名牌',
  'scan.checkpoint': '收集打卡小石', 'scan.checkpoint.repeat': '重複掃描打卡小石', 'scan.checkpoint.closed': '掃描未開放的打卡小石',
  'scan.station': '發卡站掃描', 'scan.attendee': '掃描玩家名牌', 'scan.operator': '工作模式掃描', 'scan.booth': '掃描攤位',
  'station.bind': '綁定發卡站標籤', 'booth.visit': '造訪攤位', 'booth.complete': '完成攤位任務',
  'battle.invite': '發出對戰邀請', 'battle.accept': '接受對戰', 'battle.cancel': '取消對戰邀請',
  'battle.invite.expired': '對戰邀請逾時', 'battle.round': '對戰回合', 'battle.peek': '使用透視卡', 'battle.settle': '對戰結算',
  'friend.request': '發出互掃邀請', 'friend.add': '成為好友', 'mission.complete': '完成任務', 'hint.redeem': '兌換提示', 'hint.earn': '獲得提示',
  'pack.open': '開卡包', 'egg.buy': '孵蛋', 'series.complete': '完成星球系列',
  'early.claim': '領取早鳥獎勵', 'early.unlock': '解鎖早鳥獎勵', 'mock.photo': '拍照獎勵',
  'reward.agenda': '議程發包', 'reward.remote': '遠端發包', 'admin.inventory': '管理調整庫存', 'admin.role': '調整掃描角色',
};

function signed(value) { return value == null ? '—' : delta.format(value); }

export function PlayerHistory({ playerId }) {
  const { writable, busy, submit } = useDashboard();
  const [page, setPage] = useState(null);
  const requesting = busy === 'playerHistory';

  function load(index, cursors) {
    const before = cursors[index];
    submit({ action: 'playerHistory', args: { playerId, limit, ...(before ? { before } : {}) } }, title, {
      onResult: (result) => {
        if (result) setPage({ index, cursors, ...result.playerHistory });
      },
    });
  }

  const history = page?.playerId === playerId ? page : null;
  return <Card title={title}>
    <div className="report-content">
      <p className="hint">僅顯示所選玩家的遊戲紀錄，最新在前，每頁最多 {limit} 筆，不含登入或聯絡資料。</p>
      {history ? <div aria-busy={requesting}>
        <DataTable caption={title} empty="此玩家沒有可顯示的遊戲紀錄。"
          headings={['時間（台灣）', '操作', '金幣變動', '卡包變動', '卡牌變動', '透視卡變動']}
          rows={history.entries.map(({ at, position, kind, coins, packDelta, cardDelta, peekDelta }) => [position,
            <TaipeiTime value={at} />, Object.hasOwn(kinds, kind) ? kinds[kind] : '其他遊戲操作',
            signed(coins), signed(packDelta), signed(cardDelta), signed(peekDelta)])} />
      </div> : null}
      <nav className="roster-pages history-pages" aria-label="玩家遊戲歷程分頁">
        <span role="status">{requesting ? '正在載入遊戲歷程…' : history ? `第 ${history.index + 1} 頁 · ${number(history.entries.length)} 筆` : ''}</span>
        <button type="button" className="button outlined" disabled={!writable} onClick={() => load(0, newest)}>
          {history ? '重新載入最新紀錄' : '查看玩家歷程'}
        </button>
        {history ? <>
          <button type="button" className="button outlined" disabled={!writable || history.index === 0}
            onClick={() => load(history.index - 1, history.cursors)}>上一頁歷程</button>
          <button type="button" className="button outlined" disabled={!writable || !history.nextCursor}
            onClick={() => load(history.index + 1, [...history.cursors.slice(0, history.index + 1), history.nextCursor])}>下一頁歷程</button>
        </> : null}
      </nav>
    </div>
  </Card>;
}
