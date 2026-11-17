// 全仓唯一 fs 路径推导点（arch-spec §2.3 / 门 5）：一切以模块自身位置上溯推导文件系统路径的逻辑
// 一律收敛到本文件；其余模块禁止再出现 fileURLToPath(import.meta.url) 式推导。
// 导出：ROOT / DATA_DIR / DB_PATH / CONFIG_PATH / PUBLIC_DIR / OUTPUT_DIR。
// 注意：OUTPUT_DIR 仅为默认产物根（ROOT/output），运行时仍受 config.outputDir 覆盖；
//       migrate.readOutputDir() 解析的是 CWD 相对 ./output，不经本模块。
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// 由 src/core/ 上溯两级 = 项目根
export const ROOT = resolve(__dirname, '..', '..');
export const DATA_DIR = join(ROOT, 'data');
export const DB_PATH = join(DATA_DIR, 'app.db');
export const CONFIG_PATH = join(DATA_DIR, 'config.json');
export const PUBLIC_DIR = join(ROOT, 'public');
export const OUTPUT_DIR = join(ROOT, 'output');
