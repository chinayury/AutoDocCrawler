// 中心通道注册表（F-17）：通道清单/描述/启发式特征、通道解析、LLM prompt 词表、无 key 兜底决策树的唯一来源。
// 新增第五通道（如 rss）= 新建 channels/rss.mjs（stageAdapter+run）+ 本表一行注册，orchestrator/autonomous/
// llmAgent 零改动（两份重复 pickChannel 映射与硬编码词表已删除，全部改由本表消费）。
import * as apiClient from './apiClient.mjs';
import * as kbDownload from './kbDownload.mjs';
import * as repoMirror from './repoMirror.mjs';
import * as siteCrawl from './siteCrawl.mjs';

export const CHANNELS = {
  api: { module: apiClient, description: '官方 API 直取（recursive_tree/direct_url_list/single_call）', heuristics: '侦察发现 openapi/swagger/api 端点，或浏览器 XHR 抓到 JSON 接口' },
  kb: { module: kbDownload, description: '知识库归档下载（zip/tar.gz/pdf/epub 原件）', heuristics: '页面存在 zip/tar.gz/tgz/pdf/epub 下载位' },
  repo: { module: repoMirror, description: '文档源码仓库镜像（tarball 字节级保真）', heuristics: 'github/gitee 官方文档仓库且 tarball 可达' },
  crawl: { module: siteCrawl, description: '站点抓取（HTML 目录树 → 正文转换 → 图片本地化）', heuristics: '静态可达的 HTML 文档站' },
};

// 决策 channel → 通道模块（未知通道返回 null，由调用方按「未知通道」显式报错/跳过）
export function resolveChannel(name) {
  return CHANNELS[String(name || '').trim()]?.module ?? null;
}

// 已注册通道名清单（'gated' 是决策哨兵而非通道模块，不在此列）
export function channelNames() {
  return Object.keys(CHANNELS);
}

// llmAgent SYSTEM_PROMPT 通道词表唯一来源（决策输出合法值 = 注册通道 + gated 哨兵）
export function channelPromptCatalog() {
  return `${channelNames().join('|')}|gated`;
}

// 无 LLM 兜底决策树唯一来源（原 llmAgent.fallbackDecide 硬编码迁入；2.⑤ 的可观测变量推导，与 LLM 无关）：
// 优先级 api > kb > repo > crawl > gated
export function heuristicChannel(r = {}) {
  if (r.api) {
    // SPA XHR 发现的 API（recon 用浏览器抓 XHR），疑似递归 tree，默认 recursive_tree + 常见命名
    // 锐捷案例：source='browser' + endpoint 含 list → recursive_tree + childParam='nodeToken'
    if (r.api.source === 'browser' && /list|tree|menu|catalog|door/i.test(r.api.endpoint)) {
      return {
        channel: 'api', strategy: 'recursive_tree',
        api: {
          endpoint: r.api.endpoint,
          childParam: 'nodeToken', idField: 'id', urlField: 'url', textField: 'text',
          childrenField: 'trees', maxDepth: 5, rootParams: {},
        },
        reason: '侦察发现 SPA API 端点（决策树①，浏览器 XHR 发现，默认 recursive_tree）',
      };
    }
    return { channel: 'api', strategy: 'single_call', api: { endpoint: r.api.endpoint }, reason: '侦察发现官方API端点（决策树①，无LLM默认single_call）' };
  }
  if (r.kb) return { channel: 'kb', kb: r.kb, reason: '侦察发现知识库下载链接（决策树②）' };
  if (r.repo && r.repo.tarballReachable) return { channel: 'repo', repo: r.repo, reason: '侦察发现文档源码仓库（决策树③）' };
  if (r.probe && r.probe.ok) return { channel: 'crawl', reason: '静态可达，走站点抓取（决策树④）' };
  return { channel: 'gated', reason: '不可达或需授权，如实标注不爬（决策树⑤）' };
}
