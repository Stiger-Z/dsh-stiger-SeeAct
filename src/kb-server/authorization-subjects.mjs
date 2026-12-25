/**
 * authorization-subjects.mjs —— 授权对象 / 角色成员的知识服务账号规范化。
 *
 * 管理 HTTP 与命令行共用这一份规则：授权对象只能是 users.json 里已存在的使用者账号
 * （票 15：不再接受任意旧用户字符串，也绝不自动创建账号；管理员命名空间不参与，
 * 与使用者同名时按使用者账号处理）。allowUnknown 只跳过这里的账号存在性检查；
 * 下游 grantPack / revokePack / addRoleMember / removeRoleMember 仍各自要求真实账号，
 * 所以撤销 / 移出路径也实际只接受 users.json 里的已有账号。
 */
import { KbError } from '../kb/pack.mjs';
import { adminUsernames } from './accounts.mjs';
import { listUsers } from './user-accounts.mjs';

const str = (value) => String(value ?? '').trim();

/**
 * @param {string} dataDir
 * @param {unknown} value
 * @param {{ rejectAdmin?: boolean, allowUnknown?: boolean }} [options]
 * @returns {string}
 */
export function resolveAuthorizationUser(dataDir, value, { rejectAdmin = true, allowUnknown = false } = {}) {
  const raw = str(value);
  if (!raw) return '';
  const key = raw.toLowerCase();
  const user = listUsers(dataDir).users.find((item) => str(item.username).toLowerCase() === key);
  if (user) return str(user.username);
  if (rejectAdmin && adminUsernames(dataDir).some((name) => str(name).toLowerCase() === key)) {
    throw new KbError('管理员账号不能作为授权对象或角色成员，请选择知识服务账号', 'KB_BAD_ARGS');
  }
  if (allowUnknown) return raw;
  throw new KbError(
    `没有这个知识服务使用者账号：${raw}（授权对象只能是已存在的使用者账号；管理员账号不能作为授权对象，也不会自动创建账号）`,
    'KB_NOT_FOUND',
  );
}
