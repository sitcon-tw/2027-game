import { inventoryNames, nameOf, number, planetNames, rosterRoleNames, time } from './game.js';
import { Card, DataTable, Icon } from './ui.jsx';

const decimalFormat = new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 2 });
const percentFormat = new Intl.NumberFormat('zh-TW', { style: 'percent', maximumFractionDigits: 1 });
const recorded = '沒有符合條件的紀錄。';
const normalCards = [inventoryNames.scissors, inventoryNames.rock, inventoryNames.paper];
const sources = {
  agenda: '議程', battle: '對戰', checkin: '報到', checkpoint: '打卡小石', compensation: '管理補發／收回',
  early: '早鳥', egg: '孵蛋', local: '離線發放', mission: '任務', pack: '開卡包',
  photo: '拍照', remote: '遠端投遞', series: '完成系列', station: '發卡站', unknown: '來源不明',
};
const friendMethods = { scan: '互掃名牌', battle: '對戰', unknown: '未記錄' };
const anomalyNames = { scan_burst: '單一玩家短時間多次掃描', tag_burst: '多位玩家短時間掃描同一標籤', battle_pair: '同一對玩家重複對戰' };

export const decimal = (value) => value == null ? '—' : decimalFormat.format(value);
export const percentage = (value) => value == null ? '—' : percentFormat.format(value);

export function TaipeiTime({ value }) {
  return value ? <time dateTime={value}>{time(value)}</time> : '—';
}

function Facts({ className = 'stats', items }) {
  return <dl className={className}>{items.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

function Distribution({ title, unit, values }) {
  return <DataTable caption={title} empty={recorded} headings={[unit, '玩家人數']}
    rows={values.map(({ value, players }) => [value, number(value), number(players)])} />;
}

function ReportTable({ title, children }) {
  return <div className="report-table"><h3>{title}</h3>{children}</div>;
}

function TimeRange({ from, to }) {
  return <><TaipeiTime value={from} /> ～ <TaipeiTime value={to} /></>;
}

export function HeatInputs({ heat, className }) {
  return <>
    <p className="hint">實際計算時間（台灣）：<TaipeiTime value={heat.asOf} /><br />統計起點：<TaipeiTime value={heat.windowStart} /></p>
    <Facts className={className} items={[
      ['近 60 分鐘有遊戲操作的玩家', number(heat.present)],
      ['已完成對戰／參與玩家', `${number(heat.completedBattles)} 場／${number(heat.participants)} 人`],
      ['人均對戰／對戰參與率', `${decimal(heat.lambda)} 場／${percentage(heat.participationRate)}`],
      ['其他來源卡牌／人均補充', `${number(heat.otherCards)} 張／${decimal(heat.supplyPerPlayer)} 張`],
      ['手牌中位數／缺牌比例', `${decimal(heat.medianHand)} 張／${percentage(heat.shortageRate)}`],
      ['人均卡牌缺口', `${decimal(heat.netGap)} 張`],
      ['基準包數／調整', `${number(heat.basePacks)} 包／${heat.adjustment > 0 ? '+' : ''}${heat.adjustment} 包`],
    ]} />
  </>;
}

export function HeatPanel({ heat, frozen = false }) {
  return <Card title={frozen ? '結算時的活動熱度' : '即時熱度與議程發包建議'}>
    {heat ? <div className="report-content">
      <p><strong>建議每人 {number(heat.recommendedPacks)} 包</strong>{heat.present === 0 ? ' · 無活動' : ''}</p>
      <HeatInputs heat={heat} />
    </div> : <p className="hint">尚無熱度統計。</p>}
  </Card>;
}

function BattleReport({ battle, frozen }) {
  return <Card title={frozen ? '結算對戰統計' : '對戰統計'}>
    <div className="report-content">
      <Facts items={[
        ['活動累計完成對戰', `${number(battle.total)} 場`], ['近 60 分鐘人均對戰', `${decimal(battle.perPresent)} 場`],
        ['玩家結果（勝／和／負）', `${number(battle.wins)}／${number(battle.draws)}／${number(battle.losses)}`],
      ]} />
      <ReportTable title="已揭曉出拳次數">
        <p className="hint">每回合每位玩家計一次；萬用卡按實際出拳計入。</p>
        <DataTable caption="出拳次數" headings={['出拳', '次數']}
          rows={battle.normalCards.map((value, index) => [index, normalCards[index], number(value)])} />
      </ReportTable>
      <ReportTable title="每位玩家累計對戰場次分布">
        <Distribution title="玩家對戰場次分布" unit="場次" values={battle.perPlayer} />
      </ReportTable>
      <ReportTable title="最近 60 分鐘對戰（每 10 分鐘，台灣時間）">
        <DataTable caption="最近一小時對戰時段" empty={recorded} headings={['時段', '完成對戰', '參與玩家']}
          rows={battle.bins.map(({ from, to, battles, participants }) => [from, <TimeRange from={from} to={to} />, number(battles), number(participants)])} />
      </ReportTable>
    </div>
  </Card>;
}

function EconomyReport({ economy, frozen }) {
  return <Card title={frozen ? '結算經濟與收藏統計' : '經濟與收藏'}>
    <div className="report-content">
      <Facts items={[
        ['一般蛋', number(economy.eggs.random)], ['指定系列蛋', number(economy.eggs.series)],
        ['完整系列總數', number(economy.completeSeries)], ['完成全收藏玩家', number(economy.completeCollections)],
        ['早鳥領取人數', number(economy.earlyClaims)], ['早鳥解鎖人數', number(economy.earlyUnlocked)],
      ]} />
      <ReportTable title="金幣發放及消耗">
        <DataTable caption="金幣發放及消耗，依來源" empty={recorded} headings={['來源', '發放', '消耗']}
          rows={economy.coins.map(({ source, issued, spent }) => [source, nameOf(sources, source), number(issued), number(spent)])} />
      </ReportTable>
      <ReportTable title="卡包發放及開啟">
        <DataTable caption="卡包發放及開啟，依紀錄來源" empty={recorded} headings={['來源', '發放', '開啟']}
          rows={economy.packs.map(({ source, granted, opened }) => [source, nameOf(sources, source), number(granted), number(opened)])} />
      </ReportTable>
      <ReportTable title="普通卡牌的持有量">
        <DataTable caption="普通卡牌持有量，依卡種" headings={['卡種', '持有張數']}
          rows={economy.normalInventory.map((value, index) => [index, normalCards[index], number(value)])} />
      </ReportTable>
      <ReportTable title="每位玩家收藏的星球數分布">
        <Distribution title="星球收藏分布" unit="星球數" values={economy.planets} />
      </ReportTable>
      {frozen ? <ReportTable title="各星球解鎖人數">
        <DataTable caption="各星球的結算解鎖人數" headings={['星球', '解鎖人數']}
          rows={economy.planetUnlocks.map((value, index) => [index, planetNames[`planet:${index}`], number(value)])} />
      </ReportTable> : null}
    </div>
  </Card>;
}

function MissionReport({ missions }) {
  return <Card title="任務與提示">
    <div className="report-content">
      <Facts items={[
        ['完成全部已分派任務的玩家', number(missions.fullyCompleted)], ['提示兌換次數', number(missions.hintsRedeemed)],
      ]} />
      <ReportTable title="依主題與任務類型">
        <p className="hint">完成時間自該玩家報到起算，只計有時間紀錄的已完成任務。</p>
        <DataTable caption="任務分派與完成，依主題與類型" empty={recorded}
          headings={['標籤', '類別', '任務類型', '分派數', '完成數', '平均完成時間（分鐘）']}
          rows={missions.topics.map(({ category, tag, own, assigned, completed, meanSeconds }) => [JSON.stringify([category, tag, own]),
            `#${tag}`, category, own ? '自己的標籤' : '其他標籤', number(assigned), number(completed), decimal(meanSeconds == null ? null : meanSeconds / 60)])} />
      </ReportTable>
      <ReportTable title="每位玩家的任務完成數分布">
        <Distribution title="任務完成數分布" unit="完成任務數" values={missions.perPlayer} />
      </ReportTable>
    </div>
  </Card>;
}

function FriendReport({ friends }) {
  return <Card title="好友統計">
    <div className="report-content">
      <Facts items={[
        ['不重複的好友配對', number(friends.pairs)],
      ]} />
      <ReportTable title="建立好友方式">
        <DataTable caption="好友配對，依建立方式" empty={recorded} headings={['方式', '配對數']}
          rows={friends.methods.map(({ method, count }) => [method, nameOf(friendMethods, method), number(count)])} />
      </ReportTable>
      <ReportTable title="每位玩家的好友數分布">
        <Distribution title="玩家好友數分布" unit="好友數" values={friends.perPlayer} />
      </ReportTable>
    </div>
  </Card>;
}

function PopulationReport({ populations, frozen }) {
  return <Card title="公開標籤與角色分布">
    <div className="report-content">
      <ReportTable title="公開標籤">
        <DataTable caption="公開標籤人數" empty={recorded} headings={['標籤', '人數']}
          rows={populations.hashtags.map(({ key, count }) => [key, `#${key}`, number(count)])} />
      </ReportTable>
      <ReportTable title="名單角色標籤（非掃描權限）">
        <DataTable caption="名單角色標籤人數" empty={recorded} headings={['角色標籤', '人數']}
          rows={populations.roles.map(({ key, count }) => [key, nameOf(rosterRoleNames, key), number(count)])} />
      </ReportTable>
      {frozen ? <ReportTable title="對立派系人數與比例">
        <DataTable caption="對立派系的結算人數比" empty={recorded} headings={['派系配對', '左方人數', '右方人數', '人數比（左：右）']}
          rows={populations.opposing.map(({ left, right, leftCount, rightCount }) => [left, `#${left} ／ #${right}`,
            number(leftCount), number(rightCount), `${number(leftCount)}：${number(rightCount)}`])} />
      </ReportTable> : null}
    </div>
  </Card>;
}

function AnomalyReport({ anomalies }) {
  return <Card title="異常訊號">
    <p className="message error"><Icon name="alert" /><strong>這些是需要人工查核的訊號，不是濫用的證據。</strong></p>
    <DataTable caption="掃描與對戰異常訊號" empty="目前沒有觸發異常訊號。" headings={['訊號', '統計區間（台灣）', '相關 ID', '次數／人數']}
      rows={anomalies.map(({ kind, from, to, subjects, count }) => [JSON.stringify([kind, from, to, subjects]),
        nameOf(anomalyNames, kind), <TimeRange from={from} to={to} />, <code>{subjects.join('、')}</code>, number(count)])} />
  </Card>;
}

function ReportDetails({ insights, frozen }) {
  return <>
    <BattleReport battle={insights.battle} frozen={frozen} />
    <div className="report-grid">
      <EconomyReport economy={insights.economy} frozen={frozen} />
      <MissionReport missions={insights.missions} />
      <FriendReport friends={insights.friends} />
      <PopulationReport populations={insights.populations} frozen={frozen} />
    </div>
    <AnomalyReport anomalies={insights.anomalies} />
  </>;
}

export function LiveInsights({ insights, heat }) {
  return <div className="view overview-reports">
    <Card title="即時遊戲統計">
      {insights ? <div className="report-content">
        <p className="hint">統計截至（台灣）：<TaipeiTime value={insights.asOf} />。遊戲統計每 5 分鐘更新一次。</p>
        <p className="hint">累計與分布以已記錄的遊戲資料計算；近 5 分鐘使用 App 與近 60 分鐘有遊戲操作是不同指標。</p>
        <Facts items={[
          ['近 5 分鐘使用 App 的玩家', number(insights.appActive)],
          ['近 60 分鐘有遊戲操作的玩家', heat ? number(heat.present) : '—'],
          ['每位玩家平均收集打卡小石', decimal(insights.checkpointMean)],
        ]} />
      </div> : <p className="hint">尚無即時遊戲統計。</p>}
    </Card>
    {insights ? <ReportDetails insights={insights} /> : null}
  </div>;
}

function FrozenCoverage({ closeout }) {
  return <div className="report-grid">
    <Card title="結算打卡小石統計">
      <DataTable caption="各打卡小石的結算掃描與收集" empty={recorded}
        headings={['編號', '區域', '掃描次數', '掃描人數', '收集人數', '掃描率', '首次掃描（台灣）', '最近掃描（台灣）']}
        rows={closeout.checkpoints.map(({ number: id, area, scans, uniqueScanners, collectedPlayers, collectionRate, firstScan, lastScan }) => [
          id, id, area, number(scans), uniqueScanners == null ? '—' : number(uniqueScanners), number(collectedPlayers), percentage(collectionRate),
          <TaipeiTime value={firstScan} />, <TaipeiTime value={lastScan} />,
        ])} />
    </Card>
    <Card title="結算發卡站統計">
      <DataTable caption="各發卡站的結算庫存與領取" empty={recorded}
        headings={['發卡站', '結算庫存', '成功領取人數', '發出包數', '最近掃描（台灣）']}
        rows={closeout.stations.map(({ id, name, remaining, recipients, packsGranted, lastScan }) => [
          id, name, remaining == null ? '庫存不明' : number(remaining), number(recipients),
          packsGranted == null ? '不明' : number(packsGranted), <TaipeiTime value={lastScan} />,
        ])} />
    </Card>
    <Card title="結算攤位統計">
      <DataTable caption="各攤位的結算造訪與任務完成" empty={recorded} headings={['攤位', '造訪人數', '任務完成人數']}
        rows={closeout.booths.map(({ id, name, visits, hasTask, completions }) => [
          id, name, number(visits), hasTask ? number(completions) : '—',
        ])} />
    </Card>
  </div>;
}

export function CloseoutReport({ closeout }) {
  return <>
    <Card title="活動結算快照">
      {closeout ? <div className="report-content">
        <p>結算時間（台灣）：<TaipeiTime value={closeout.closedAt} /></p>
        <p className="hint">本區保留活動結束當下的統計；之後的玩家資料與管理操作不會改變快照。</p>
        <Facts items={[
          ['已報到玩家', number(closeout.metrics.checkedIn)], ['未開卡包', number(closeout.metrics.packs)],
          ['手牌總數', number(closeout.metrics.handTotal)], ['金幣總數', number(closeout.metrics.coins)],
          ['每位玩家平均收集打卡小石', decimal(closeout.insights?.checkpointMean)],
        ]} />
        {!closeout.insights ? <p className="hint">此結算快照未記錄詳細的遊戲統計。</p> : null}
      </div> : <p className="hint">結束活動後會保留當次結算快照。</p>}
    </Card>
    {closeout?.heat ? <HeatPanel heat={closeout.heat} frozen /> : null}
    {closeout?.insights ? <ReportDetails insights={closeout.insights} frozen /> : null}
    {closeout ? <FrozenCoverage closeout={closeout} /> : null}
  </>;
}
