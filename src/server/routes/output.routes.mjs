// /api/output（F-13 拆分；F-31 决策：保留待前端接入——接口可用、独立产物浏览入口属前端域 F-31 半）
// 扫 settings.outputDir 根目录（多租户存储已取消，产物树回到 output/）；目录约束见 configStore（F-60）。
// finding #41：?path=<相对 outputDir 的子路径> 可选下钻——不必为看单个任务产物而全量拉取根树；
// finding #40：文件数超 20000 截断（views.mjs），truncated 如实回报而非静默少给。
import { resolve } from 'node:path';
import { settings } from '../../config/config.mjs';
import { send } from '../httpKit.mjs';
import { tree } from '../views.mjs';

export function register(add) {
  add('GET', '/api/output', async ctx => {
    const out = resolve(settings.outputDir);
    const scope = (ctx.url.searchParams.get('path') || '').trim();
    const files = await tree(out, scope);
    const truncated = files.truncated === true;
    send(ctx.res, 200, { dir: settings.outputDir, ...(scope ? { path: scope } : {}), files, ...(truncated ? { truncated: true } : {}) });
  });
}
