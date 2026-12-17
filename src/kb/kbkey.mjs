/**
 * kbkey.mjs —— 知识包签名验签**唯一内置的那把公钥**。
 *
 * 由 `node tools\kb-keygen.mjs` 生成，公钥原样粘到这里；私钥在
 * `<工作区>\99、SeeAct授权\密钥\kb-private-key.pem`（不进仓库）。
 *
 * 别把这里换成自己的实验密钥再发给客户：换公钥 = 以前签出去的包在客户机上全部验签失败。
 * 真要轮换，得先出一版客户端同时认新旧两把（`KB_PUBLIC_PEMS`），等客户都升上来再删旧的。
 */

export const KB_PUBLIC_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA/sieevnEG0ef8tZMEBGPKQmdCVxsi5YI+M+DkCbPL5I=
-----END PUBLIC KEY-----`;

/** 轮换期要同时认的多把公钥（现在只有一把）。 */
export const KB_PUBLIC_PEMS = [KB_PUBLIC_PEM];
