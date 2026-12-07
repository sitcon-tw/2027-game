const actionErrors = new Map([
  ['badgeBindingChanged', '名牌綁定已變更，請確認目前標籤 ID 再試。'],
  ['badgeTaken', '此標籤 ID 已綁定其他玩家。'],
  ['notBadge', '此標籤 ID 已保留給活動標籤，無法綁定為名牌。'],
  ['invalidUid', '請輸入 14 位十六進位標籤 ID。'],
  ['uidReserved', '此標籤 ID 已被使用或保留，請改用未綁定的 NFC 標籤。'],
  ['stationNotFound', '找不到發卡站，請重新整理後再試。'],
  ['stationStockChanged', '發卡站庫存已變更。請重新整理，從清單重新載入發卡站後再試。'],
  ['invalidStationWindow', '關閉時間必須晚於開放時間。'],
  ['stationBinderRequired', '此玩家沒有發卡站綁定權限。'],
  ['tagBoundsInvalid', '標籤下限不得大於上限。'],
  ['invalidBoothUrl', '請輸入不含帳號或密碼的完整 HTTP 或 HTTPS 網址。'],
  ['boothNotFound', '找不到攤位，請重新整理後再試。'],
  ['boothExists', '此攤位識別碼已存在。請使用其他識別碼，或從清單編輯原攤位。'],
  ['checkpointNotFound', '找不到打卡小石，請重新整理後再試。'],
  ['checkpointExists', '這個打卡小石編號已存在。'],
  ['tagBindingChanged', '此標籤 ID 的綁定已變更，請重新整理後再試。'],
  ['invalidImportSize', '請至少輸入一筆，每批最多 1,000 筆、64,000 字元；必要時請分批。'],
  ['invalidRoleLabel', '請選擇有效的名單角色標籤。'],
  ['invalidHistoryCursor', '無法取得這一頁歷程，請重新載入最新紀錄。'],
  ['registryStatusChanged', '目前狀態已變更，請重新整理並確認後再試。'],
  ['playerNotFound', '找不到玩家帳號，請重新整理後再試。'],
  ['tagNotRegistered', '此 NFC 標籤尚未登錄。'],
  ['tagDisabled', '此 NFC 標籤已停用或移除，無法使用。'],
  ['invalidInventoryAdjustment', '請選擇有效的資源與數量。'],
  ['inventoryChanged', '資源數量已變更，請更新資料後再試。'],
  ['inventoryInsufficient', '持有數量不足，無法收回。'],
  ['inventoryLimit', '超過資源持有上限。'],
  ['inventoryBattleActive', '玩家正在對戰，無法收回手牌。'],
  ['audienceChanged', '符合條件的收件者或投遞內容已變更。請重新預覽，再確認發送。'],
  ['emptyAudience', '沒有符合條件的收件者。請調整發送對象後重新預覽。'],
  ['invalidAudience', '請選擇有效的發送對象，並確認公開標籤或玩家 ID 的格式。'],
  ['deliveryConflict', '此投遞識別碼已使用。請查看投遞紀錄或改用新的識別碼。'],
  ['invalidAgendaTime', '請輸入有效的議程結束時間（台灣時間）。'],
  ['agendaConflict', '此議程時段已確認、結束或變更。請重新整理；若尚未發送，請先取消再修改。'],
  ['agendaNotFound', '找不到此議程時段，請重新整理後再試。'],
  ['eventInactive', '活動進行中才可執行這項操作。'],
  ['eventBefore', '活動尚未開始，無法執行這項操作。'],
  ['eventEnded', '活動已結束，無法執行這項操作。'],
  ['invalidArgument', '欄位格式或數值不正確，請確認後再試。'],
]);

export function describeApiError(message) {
  if (typeof message === 'string' && message) return message;
  if (!message || typeof message.code !== 'string') return '操作失敗';
  if (message.code === 'invalidImportRow') {
    const row = message.args?.row;
    const location = Number.isSafeInteger(row) && row > 0 ? `第 ${row} 行` : '清單中有一筆資料';
    return `${location}的格式不正確或已保留，整批未匯入。`;
  }
  if (message.code === 'invalidRosterRow') {
    const row = message.args?.row;
    const location = Number.isSafeInteger(row) && row > 0 ? `第 ${row} 行` : '名單中有一筆資料';
    return `${location}的 CSV 或玩家 ID 格式不正確，整批未匯入。`;
  }
  if (actionErrors.has(message.code)) return actionErrors.get(message.code);
  const words = message.code.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[_.]/g, ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}
