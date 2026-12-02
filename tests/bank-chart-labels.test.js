// 「活力效能分析」图的横轴标签必须与它实际统计的滚动窗口一致。
// 这张图的窗口是「今天往前滚动 7 天」，不是周一起算的自然周；
// 旧标签写「本周/上周」会让人误以为是自然周，所以用日志桶把标签钉到真实窗口上。
import { describe, it, expect, afterEach } from 'vitest';
import { api } from './shim.js';

const at = (y, m, d, h = 12) => new Date(y, m - 1, d, h, 0, 0, 0).getTime();
const TODAY = at(2026, 5, 10);

afterEach(() => { api.__setClockForTest(null); });

const dayAgoKey = n => api.dayKeyOf(api.addDays(api.dayStart(TODAY), -n));

function setup() {
  api.__setClockForTest(() => TODAY);
  api.resetState({});
  // 每天只放「产出」：图里产出柱高 = 该窗口内各天 prod 之和，可直接反查窗口边界
  api.patchState(s => {
    s.ext.stats.daily = {};
    [[0, 1], [6, 2], [7, 4], [13, 8], [14, 16]].forEach(([days, prod]) => {
      s.ext.stats.daily[dayAgoKey(days)] = { prod };
    });
  });
}

function renderChart() {
  api.drawVitalityFlowChart();
  return globalThis.document.getElementById('flowChart').innerHTML;
}

describe('活力效能分析图：标签与实际窗口一致', () => {
  it('标签写明天数区间，且每根柱子只统计它标注的那段窗口', () => {
    setup();
    const tips = [...renderChart().matchAll(/产出 · (.*?)<br><b>(.*?)<\/b> 活力/g)]
      .map(m => ({ label: m[1], value: Number(m[2]) }));

    expect(tips.map(t => t.label)).toEqual(['最近 7 天', '7–13 天前', '14–20 天前', '21–27 天前']);
    // 今天+6 天前 → 最近 7 天；7 天前+13 天前 → 7–13 天前；14 天前 → 14–20 天前；其余为空
    expect(tips.map(t => t.value)).toEqual([3, 12, 16, 0]);
  });
});
