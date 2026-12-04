/**
 * 判分的門檻，全部集中在這裡。
 *
 * 單位是 KanjiVG 的座標（整個字 109×109），所以 22 大約是字寬的 20%。
 * 刻意先給寬鬆的值——一開始就嚴格的話，寫對了卻一直被判錯，人會直接放棄。
 * 實際用過之後往下調。
 */
export interface Thresholds {
  /** 起筆點可以離範本多遠。用來抓「從另一端起筆」和筆順顛倒 */
  startMax: number
  /** 逐點平均距離的上限。超過就是形狀偏了 */
  shapeMax: number
  /** 平均距離在這之內算寫得好 */
  shapeGood: number
  /**
   * 相似字：寫出來比範本更像另一個同筆數的假名，而且近了這麼多，就判 ✕。
   * ね 和 れ 的範本只差 10.7，比 shapeMax 還小——不比對別的字的話，寫成 れ 也會過。
   */
  confuseStrong: number
  /** 近了這麼多但還不到 confuseStrong：本來 ◎ 的降成 △ 提醒一下 */
  confuseWeak: number
  /**
   * 收尾方向可以差幾度。只檢查「收尾決定是哪個字」的筆（わ／れ／ね 的第 2 筆、め／ぬ…）：
   * 這些字其他地方幾乎一樣，平均距離被前面那一大段稀釋，收尾寫錯也會過
   */
  endTurn: number
}

/** Apple Pencil：有筆尖精度，可以稍微嚴一點 */
export const PEN: Thresholds = {
  startMax: 22,
  // 形狀是在「整個字對齊大小、位置之後」比的（見 score.ts），不再被寫小、寫偏拉高，可以收緊
  shapeMax: 13,
  shapeGood: 9,
  // 用範本加位移、縮放、抖動模擬：故意寫成相似字能抓到 87–98%，
  // 寫對但很潦草的被誤判成 ✕ 在 2220 次裡最多 5 次（scripts 見 score.test.ts）
  confuseStrong: 3,
  confuseWeak: 1.5,
  endTurn: 45,
}

/** 手指或滑鼠：接觸面積大、控制差，門檻放寬 */
export const FINGER: Thresholds = {
  startMax: 30,
  shapeMax: 17,
  shapeGood: 14,
  // 手指抖得多，要差更多才敢說寫成別的字
  confuseStrong: 4,
  confuseWeak: 2,
  endTurn: 55,
}

export function thresholdsFor(penOnly: boolean): Thresholds {
  return penOnly ? PEN : FINGER
}
