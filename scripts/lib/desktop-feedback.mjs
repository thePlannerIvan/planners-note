import { existsSync } from 'node:fs';

// Resolve only the installed sibling. Never import a module selected by a document or a page.
const desktopUrl = new URL('../../../planners-review-core/scripts/lib/desktop.mjs', import.meta.url);
const feedbackUrl = new URL('./feedback.mjs', desktopUrl);

export async function desktopFeedback(file, options) {
  if (!options) return null;
  if (!existsSync(desktopUrl) || !existsSync(feedbackUrl)) {
    console.error('当前只能本地保存。如需将反馈送回原对话，请安装或更新审阅核心后重新打开文档。\nnpx skills add thePlannerIvan/planners-review-core');
    return null;
  }
  const { desktopOrigin, desktopDelivery } = await import(desktopUrl);
  const env = options.env ?? process.env;
  const origin = desktopOrigin(env);
  if (!origin) return null;
  const deliver = options.deliver ?? desktopDelivery(origin, { env });
  if (!deliver) return { origin };
  const { createFeedback } = await import(feedbackUrl);
  const box = createFeedback({ origin, surface: file, deliver, root: options.root });
  // Older Core installations can still deliver and read receipts.
  let recovery;
  try {
    const bridge = await import(new URL('../../assets/review-bridge.js', desktopUrl));
    recovery = bridge.default.withDeliveryRecovery(box);
  } catch { /* No retry without a compatible recovery policy. */ }
  return {
    origin,
    deliveryAction: recovery?.deliveryAction,
    recoverDelivery: recovery?.recoverDelivery,
    receipt: box.receipt,
    async submit(task) {
      box.save(task.id, task);
      return box.submit(task.id, taskNotice(task));
    },
  };
}

export function taskNotice(task) {
  return 'Planners-note 任务 ' + task.id + '。仅在原会话用 tasks <文档或审阅面> --claim ' + task.id
    + ' --session <原会话 ID> 领取。若 resumed 为 true、认领失败或已撤回，停止重复处理。'
    + '以认领回执为准，重验锚点，用 suggest 提交建议，勿直接改写正文。完成后按原会话完结本批并回报结果。';
}
