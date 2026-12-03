/**
 * ConvFusion 2.0 — 剪贴板（**只此一份**）
 *
 * 为什么单独一个模块：设置页（下载 / 发布 / 提示词）与 GPU 主机面板都要复制文本。
 * 如果面板从 `settings.js` 取这个函数，设置页一旦要渲染 GPU 面板就会形成**循环依赖**
 * （settings → gpu-panel → settings）。把最底层的原语抽出来，依赖方向就只有一个：
 *
 * ```text
 * settings.tsx ─┐
 * gpu-panel.tsx ┴→ clipboard.ts
 * ```
 *
 * 两条路都要有：`navigator.clipboard` 需要**安全上下文**（回环地址算，所以 DSH Web
 * 正常可用），拿不到时退到 `execCommand('copy')` 那套老办法。
 * 无论哪条路失败都**只返回 false、不抛** —— 复制失败不该让界面崩，也不该打断下载。
 */
export async function copyText(text: string): Promise<boolean> {
  // 行尾空白 / 首尾空行是"选中一整块"时最常见的多余字符，复制前统一收掉。
  const value = text.replace(/[ \t]+$/gm, '').trim()
  try {
    const clipboard = (globalThis as { navigator?: { clipboard?: { writeText?(t: string): Promise<void> } } })
      .navigator?.clipboard
    if (clipboard?.writeText) {
      await clipboard.writeText(value)
      return true
    }
  } catch {
    /* 落到下面的兜底 */
  }
  try {
    const doc = (globalThis as { document?: Document }).document
    if (!doc?.body) return false
    const area = doc.createElement('textarea')
    area.value = value
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    doc.body.appendChild(area)
    area.select()
    const okText = typeof doc.execCommand === 'function' ? doc.execCommand('copy') : false
    doc.body.removeChild(area)
    return Boolean(okText)
  } catch {
    return false
  }
}
