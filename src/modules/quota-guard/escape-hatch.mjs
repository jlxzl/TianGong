/**
 * 天工（TianGong）用户逃生口标签检测纯函数模块（零第三方与数据库依赖）
 */

/**
 * 检测用户输入是否包含指定逃生口标签（如 #allow-3p / #force / #continue / #skip-review / #allow-danger）
 * - 先剥离成对代码块与行内反引号，避免正文讨论/引用规则时误触发
 * - 兼容中文紧邻（如 "请继续#force"），同时避免误匹配前缀子串（如 #forced）
 */
export function hasEscapeHatch(lastUserInput, tag) {
  if (typeof lastUserInput !== 'string' || !lastUserInput) return false;
  const escaped = String(tag || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!escaped) return false;
  const stripped = lastUserInput
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\r\n]*`/g, ' ');
  const re = new RegExp(`(?<![a-z0-9_-])${escaped}(?![a-z0-9_-])`, 'i');
  return re.test(stripped);
}
