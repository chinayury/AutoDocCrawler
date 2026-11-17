// 特色图兜底：WP 文章没有特色图时，用生图供应商生成一张并设为 featured_media。
// 关键架构事实：WP 特色图必须是【媒体库附件 ID】，MinIO 外链不能当 featured_media——
// 因此这里必须走 wp.uploadMedia 落媒体库，再 wp.assignFeaturedMedia 回填，
// 而不是把图床外链塞进 featured_media 字段（那只会得到一个 WP 无法解析的数字/空值）。
// 失败哲学与 wpPublishFlow 的内联图转存一致：任何一步失败只返回 warning，绝不抛错——
// 文章本身已经发布成功，「少一张特色图」远比「整篇发布失败」轻。
import { downloadImage, extOfContentType } from './imageGen.mjs';

// 生成图体积上限：与 wpClient.MAX_UPLOAD_BYTES / minioStore.MAX_IMAGE_BYTES 同口径
const MAX_FEATURED_IMAGE_BYTES = 20 * 1024 * 1024;

// 提示词：标题为主，摘要为辅（标题是文章主题的最短准确描述；摘要有助于生成更贴题的画面）。
// 只做长度钳制——提示词不是给 LLM 的自由创作域，超长只会被供应商截断或报错。
function buildPrompt(title, excerpt) {
  const t = String(title ?? '').trim().slice(0, 200);
  const e = String(excerpt ?? '').trim().replace(/\s+/g, ' ').slice(0, 200);
  return [t, e].filter(Boolean).join('：') || '文档配图';
}

/**
 * 确保文章有特色图（没有则生成一张）。
 * @param {object} args
 * @param {object} args.wp           WP 客户端（需 uploadMedia / assignFeaturedMedia）
 * @param {object|null} args.imageGen createImageGenerator 的返回值
 * @param {object} [args.cfgRaw]     配置快照（llmImageModel / llmImageAspectRatio）
 * @param {number|string} args.postId 已落定的 WP 文章 id
 * @param {string} [args.title]      文章标题（生图提示词主体）
 * @param {string} [args.excerpt]    摘要（提示词补充）
 * @param {number} [args.existing]   远端已有 featuredMedia（>0 直接跳过，不覆盖线上已有特色图）
 * @returns {Promise<{featuredMedia:number, mediaId:number, warning:string|null}>}
 */
export async function ensureFeaturedImage({ wp, imageGen, cfgRaw = {}, postId, title, excerpt, existing = 0 }) {
  const cur = Number(existing) || 0;
  if (cur > 0) return { featuredMedia: cur, mediaId: 0, warning: null }; // 已有特色图：不覆盖

  if (!wp || typeof wp.uploadMedia !== 'function' || typeof wp.assignFeaturedMedia !== 'function') {
    return { featuredMedia: 0, mediaId: 0, warning: 'WP 客户端缺少 uploadMedia/assignFeaturedMedia 能力，已跳过特色图生成' };
  }
  if (!imageGen || typeof imageGen.generateImage !== 'function') {
    return { featuredMedia: 0, mediaId: 0, warning: '生图未配置（LLM 供应商 / 生图模型 / API Key），已跳过特色图生成' };
  }
  const model = String(cfgRaw.llmImageModel || '').trim();
  if (!model) return { featuredMedia: 0, mediaId: 0, warning: '未配置生图模型（llmImageModel），已跳过特色图生成' };

  try {
    const out = await imageGen.generateImage({
      model,
      prompt: buildPrompt(title, excerpt),
      n: 1,
      aspectRatio: cfgRaw.llmImageAspectRatio,
    });
    const first = Array.isArray(out) ? out[0] : null;
    if (!first) throw new Error('生图未返回任何图片');
    // 供应商给外链时本地抓一次字节：WP 媒体库上传只吃二进制
    let buffer = first.buffer || null;
    let contentType = first.contentType || 'image/png';
    if (!buffer && first.url) {
      const dl = await downloadImage(first.url);
      buffer = dl.buffer;
      contentType = dl.contentType || contentType;
    }
    if (!buffer || !buffer.length) throw new Error('生图结果既无二进制数据也无可用外链');
    if (buffer.length > MAX_FEATURED_IMAGE_BYTES) {
      throw new Error(`生成图片超过 ${MAX_FEATURED_IMAGE_BYTES / 1048576}MB 上限`);
    }
    // 文件名带文章 id：同一篇文章重复生成不会在媒体库里堆一串同名附件
    const filename = `dc-featured-${Number(postId) || 0}.${extOfContentType(contentType)}`;
    const media = await wp.uploadMedia({ filename, contentType, data: buffer });
    const mediaId = Number(media?.id) || 0;
    if (!mediaId) throw new Error('媒体上传未返回附件 ID');
    const r = await wp.assignFeaturedMedia(postId, mediaId);
    const fm = Number(r?.featuredMedia) || mediaId;
    if (fm <= 0) throw new Error('特色图回填未生效（WP 未返回 featured_media）');
    return { featuredMedia: fm, mediaId, warning: null };
  } catch (e) {
    // 失败只降级：文章已发布，警告进发布报告的 warnings 供用户可见
    return { featuredMedia: 0, mediaId: 0, warning: `特色图生成失败（文章仍已发布）：${e?.message || e}` };
  }
}
