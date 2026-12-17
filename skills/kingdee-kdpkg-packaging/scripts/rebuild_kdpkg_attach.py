# -*- coding: utf-8 -*-
r"""
kdpkg 通用附加脚本 (attach): 直接把 DLL + 菜单 + SQL 附加进 BOS 导出的包
=====================================================================
用法:
    python rebuild_kdpkg_attach.py --shell <BOS导出的composite kdpkg路径> [选项]
    python rebuild_kdpkg_attach.py --shell "D:\...\作业成本解决方案_V2.0\安装包\作业成本解决方案_V2.0.0.0.0.1.kdpkg" --dry-run

核心思想
--------
基底 = BOS 最新导出的包本身 (元数据 dym/dymx/wb/cv 以 BOS 为准), 不是上一个版本。
唯一必填输入 = --shell (BOS 导出的壳包), 其余全部自动:
    DLL   : K3Cloud 实装目录的 TAWI.ZYCB.BOS.Business.PlugIn.dll (哈希自动探测,
            变化就替换 AM 内容文件 + 更新 manifest HashCode)
    菜单   : 00、作业成本_菜单发布Sql\menu.sql (用户 2026-08-20 指定菜单发布唯一来源)
    SQL   : 全量镜像 90、SQL开发 (排除 98、/99、目录, SQLSERVER/GO 声明, ensure_go 补 GO 结尾)
流程 = 展开壳 → 自动读当前版本 +1 → 附加三样 → makecab → composite → 验证 → 交付到 安装包/
--dry-run: 只出计划 (版本/DLL/菜单/SQL 计数与哈希), 不构建不交付。

可选覆盖: --version --sql-src --menu --dll --out --force
"""
import os, re, sys, hashlib, shutil, subprocess, argparse

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

# ---------------- 项目默认路径 (可用 CLI 覆盖) ----------------
SQLDEV   = r"D:\项目开发\01、金蝶云星空开发项目\02、作业成本\TAWI.ZYCB.BOS.Business.PlugIn\90、SQL开发"
MENU_SRC = r"D:\项目开发\01、金蝶云星空开发项目\02、作业成本\TAWI.ZYCB.BOS.Business.PlugIn\01、部署包\00、作业成本_菜单发布Sql\menu.sql"
DLL_DEPLOY = r"D:\Program Files (x86)\Kingdee\K3Cloud\WebSite\Bin\TAWI.ZYCB.BOS.Business.PlugIn.dll"
DLL_NAME = "TAWI.ZYCB.BOS.Business.PlugIn.dll"
MAKECAB  = r"C:\Windows\System32\makecab.exe"
EXPAND   = r"C:\Windows\System32\expand.exe"
BUILD    = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "build")

# 框架 SQL 文件名 (Sql/ 目录, 不走 CommonFile 同步)
FRAMEWORK_SQLS = {"menu.sql", "topClass.sql", "subSystem.sql", "Permission.sql",
                  "NoteTemplateLanguage.sql", "WNReportDevReport.sql"}

FAIL = 0
def check(cond, msg):
    global FAIL
    if not cond:
        print("  [X] " + msg); FAIL += 1
    else:
        print("  [OK] " + msg)

def sha1_bytes(b):
    return hashlib.sha1(b).hexdigest().upper()

GO_RE = re.compile(rb'GO\s*;?\s*$', re.IGNORECASE)
def ensure_go(data):
    """规范化 SQL 内容: 确保以 GO 批分隔符结尾 (部署引擎丢无 GO 的尾批, 对象不建)."""
    if GO_RE.search(data):
        return data
    return data.rstrip(b'\r\n \t') + b'\r\nGO\r\n'

def sha1_file(p):
    h = hashlib.sha1()
    with open(p, "rb") as f:
        for c in iter(lambda: f.read(1 << 16), b""):
            h.update(c)
    return h.hexdigest().upper()

def read_utf8(p):
    with open(p, "r", encoding="utf-8-sig", newline="") as f:
        return f.read()

def write_utf8(p, text):
    with open(p, "w", encoding="utf-8-sig", newline="") as f:
        f.write(text)

def expand_cab(cab, out_dir):
    if os.path.exists(out_dir):
        shutil.rmtree(out_dir)
    os.makedirs(out_dir)
    r = subprocess.run([EXPAND, cab, "-F:*", out_dir],
                       capture_output=True, text=True, encoding="utf-8", errors="replace",
                       timeout=120)
    if r.returncode != 0:
        raise RuntimeError("expand 失败: " + cab + "\n" + r.stdout[-1500:] + r.stderr[-1500:])

def makecab(entry_lines, ddf_path, out_dir, cabinet_name):
    ddf = ".OPTION EXPLICIT\r\n" \
          ".Set CabinetName1=" + cabinet_name + "\r\n" \
          ".Set DiskDirectoryTemplate=" + out_dir + "\r\n" \
          ".Set CompressionType=MSZIP\r\n" \
          ".Set CompressionMemory=21\r\n" \
          ".Set MaxDiskSize=0\r\n" \
          ".Set Cabinet=on\r\n" \
          ".Set Compress=on\r\n" \
          + entry_lines
    with open(ddf_path, "w", encoding="ascii") as f:
        f.write(ddf)
    r = subprocess.run([MAKECAB, "/f", ddf_path],
                       capture_output=True, text=True, encoding="utf-8", errors="replace",
                       cwd=out_dir, timeout=600)
    if r.returncode != 0:
        print(r.stdout[-2000:]); print(r.stderr[-2000:])
        raise RuntimeError("makecab 失败: " + cabinet_name)
    out = os.path.join(out_dir, cabinet_name)
    if not os.path.exists(out):
        raise RuntimeError("makecab 未产出: " + out)
    return out

def bump_version(v):
    """0.0.0.1 -> 0.0.0.2 (最后一个数字 +1)."""
    parts = v.split(".")
    parts[-1] = str(int(parts[-1]) + 1)
    return ".".join(parts)

def build_target_set():
    """镜像 SQLDEV: 排除 98、/99、目录, 文件名去重(取第一个并告警), 返回 {文件名: 源路径}.

    98、= 现场手工交付件（如 MES 中间表建表/授权，含 YourDatabase/YourLoginName 占位符）：
    这些脚本要在客户现场替换占位符后**手工执行**，进包会被安装引擎自动跑到目标库上
    （USE [YourDatabase] 失败后连接留在目标库 ⇒ 就地建表/建登录），必须剪掉。
    """
    candidates = {}
    for dp, dirs, fns in os.walk(SQLDEV):
        dirs[:] = [d for d in dirs if not d.startswith(("98、", "99、"))]
        for fn in fns:
            if fn.lower().endswith(".sql"):
                rel = os.path.relpath(dp, SQLDEV).replace("\\", "/")
                candidates.setdefault(fn, []).append((rel, os.path.join(dp, fn)))
    target_src, dup_warn = {}, []
    for fn, paths in candidates.items():
        if len(paths) > 1:
            dup_warn.append(fn)
            target_src[fn] = paths[0][1]  # 确定性取第一个, 告警
        else:
            target_src[fn] = paths[0][1]
    return target_src, dup_warn

# ================================================================
def main():
    global SQLDEV, MENU_SRC, DLL_DEPLOY
    ap = argparse.ArgumentParser(description="kdpkg 通用附加脚本: 把 DLL+菜单+SQL 附加进 BOS 导出的包")
    ap.add_argument("--shell", required=True, help="BOS 导出的 composite kdpkg 路径 (唯一必填)")
    ap.add_argument("--version", help="目标版本 (默认: 壳版本 +1)")
    ap.add_argument("--sql-src", default=SQLDEV)
    ap.add_argument("--menu", default=MENU_SRC)
    ap.add_argument("--dll", default=DLL_DEPLOY)
    ap.add_argument("--metadata", action="append", metavar="PATH",
                    help="新增/覆盖的元数据对象 (.dym/.dymx 文件或目录, 可多次). "
                         "手工重建唯一能补的元数据面: 把文件挂成 BusinessObjectCollection 资源项")
    ap.add_argument("--out", help="交付目录 (默认: 壳所在目录下的 安装包)")
    ap.add_argument("--dry-run", action="store_true", help="只出计划不构建")
    ap.add_argument("--force", action="store_true", help="目标版本==当前版本仍继续")
    global FAIL
    args = ap.parse_args()
    SQLDEV, MENU_SRC, DLL_DEPLOY = args.sql_src, args.menu, args.dll

    shell = os.path.abspath(args.shell)
    check(os.path.exists(shell), "壳包存在: " + shell)
    if not os.path.exists(shell):
        sys.exit(1)

    # --- 展开壳 composite ---
    shell_name = os.path.basename(shell)
    work = os.path.join(BUILD, "attach_" + re.sub(r'[^A-Za-z0-9]', '_', shell_name[:-6]))
    probe_comp = os.path.join(work, "probe_comp")
    expand_cab(shell, probe_comp)
    print(f"[展开壳] {shell_name}")

    # --- 读当前版本 + 子包定位 ---
    cmtext = read_utf8(os.path.join(probe_comp, "app.manifest"))
    v_cur = re.search(r'<Package[^>]*?Version="([0-9.]+)"', cmtext, re.S).group(1)
    # 包名 = 壳文件名去掉 ".<v_cur>.kdpkg" 后缀 (文件名形如 "作业成本解决方案_V2.0.0.0.0.1.kdpkg")
    suffix = "." + v_cur + ".kdpkg"
    pkg_name = shell_name[:-len(suffix)] if shell_name.endswith(suffix) else re.sub(r'\.[0-9.]+\.kdpkg$', '', shell_name)
    print(f"  -> 包名 {pkg_name} / 版本 {v_cur}")
    submap = {}  # FilePath 前缀 -> 内容文件哈希
    for m in re.finditer(r'<ResourceItem[^>]*FilePath="([^"]+)"[^>]*HashCode="([0-9A-Fa-f]{40})"', cmtext):
        submap[os.path.basename(m.group(1))] = m.group(2)
    am_key = next(k for k in submap if k.startswith("程序集包"))
    dm_key = next(k for k in submap if k.startswith("元数据包"))
    v_new = args.version or bump_version(v_cur)
    if v_new == v_cur and not args.force:
        print(f"[X] 目标版本 {v_new} == 当前版本 {v_cur}, 不会重装. 用 --version 指定或 --force 强推.")
        sys.exit(1)
    check(v_new != v_cur or args.force, f"版本 {v_cur} -> {v_new}")

    # --- 展开 AM / DM 子包 ---
    probe_am = os.path.join(work, "probe_am")
    probe_dm = os.path.join(work, "probe_dm")
    expand_cab(os.path.join(probe_comp, submap[am_key]), probe_am)
    expand_cab(os.path.join(probe_comp, submap[dm_key]), probe_dm)
    print(f"  AM 子包: {am_key} 内容 {sorted(f for f in os.listdir(probe_am) if f not in ('app.manifest','app.pkgdef'))}")
    print(f"  DM 子包: {dm_key} 内容文件 {len([f for f in os.listdir(probe_dm) if f not in ('app.manifest','app.pkgdef')])} 个")

    # --- 三样资产 ---
    target_src, dup_warn = build_target_set()
    target_names = sorted(target_src)
    if dup_warn:
        print("  重名文件(取第一个, 需人工确认):", dup_warn)
    check(len(target_names) > 0, f"目标 SQL 文件集 = {len(target_names)}")
    sql_norm = {fn: ensure_go(open(target_src[fn], "rb").read()) for fn in target_names}
    sql_hash = {fn: sha1_bytes(sql_norm[fn]) for fn in target_names}
    no_go = [fn for fn in target_names if not GO_RE.search(sql_norm[fn])]
    check(len(no_go) == 0, f"全部 {len(target_names)} 个 SQL 已 GO 结尾" + (f" (残留: {no_go})" if no_go else ""))

    check(os.path.exists(MENU_SRC), "菜单源存在: " + MENU_SRC)
    menu_sha = sha1_file(MENU_SRC)
    menu_size = os.path.getsize(MENU_SRC)

    check(os.path.exists(DLL_DEPLOY), "实装 DLL 存在: " + DLL_DEPLOY)
    dll_hash = sha1_file(DLL_DEPLOY)

    # 壳 DM 现有业务 SQL 引用 (用于增删集)
    dm_man = read_utf8(os.path.join(probe_dm, "app.manifest"))
    dm_pkg = read_utf8(os.path.join(probe_dm, "app.pkgdef"))
    existing = set(re.findall(r'FilePath="StartScript' + re.escape("\\") + r'([^"]+)"', dm_man))
    existing_biz = existing - FRAMEWORK_SQLS
    add_set = sorted(set(target_names) - existing_biz)
    remove_set = sorted(existing_biz - set(target_names))
    dll_existing = re.search(r'FilePath="BIN' + re.escape("\\" + DLL_NAME) + r'"[^>]*HashCode="([0-9A-Fa-f]{40})"', dm_man)

    # 新增元数据对象 (BusinessObjectCollection)
    meta_files = []
    for p in (args.metadata or []):
        if os.path.isdir(p):
            meta_files += [os.path.join(p, f) for f in sorted(os.listdir(p))
                           if f.lower().endswith((".dym", ".dymx"))]
        else:
            meta_files.append(p)
    meta_plan = []
    for p in meta_files:
        if not os.path.exists(p):
            check(False, "元数据源存在: " + p)
            continue
        meta_plan.append((os.path.basename(p), p, sha1_file(p)))

    print("\n=== 计划 ===")
    print(f"  包名       : {pkg_name}")
    print(f"  版本       : {v_cur} -> {v_new}")
    print(f"  SQL        : 目标 {len(target_names)} 个 (新增 {len(add_set)}, 移除 {len(remove_set)})")
    if remove_set:
        for f in remove_set: print("      移除: " + f)
    print(f"  菜单       : {menu_sha[:8]} ({menu_size} bytes) {MENU_SRC}")
    print(f"  DLL        : {dll_hash[:8]} {DLL_DEPLOY}")
    if dll_existing:
        print(f"      壳已有 DLL 引用, 哈希 {dll_existing.group(1)[:8]} -> 更新为 {dll_hash[:8]}" if dll_existing.group(1) != dll_hash else "      壳已有 DLL 引用, 哈希未变")
    else:
        print("      壳无 DLL (空 <Resource />) -> 新增")
    if meta_plan:
        print(f"  元数据     : {len(meta_plan)} 个对象文件 (BusinessObjectCollection)")
        for name, p, h in meta_plan:
            print(f"      {name}  {h[:8]}  {os.path.getsize(p)} bytes")
    if args.dry_run:
        print("\n(--dry-run: 计划如上, 未构建)")
        sys.exit(0 if not FAIL else 1)

    # ============================================================
    # 阶段1: DM
    # ============================================================
    print("\n" + "=" * 70)
    print(f"阶段1: 准备 DM ({len(target_names)} SQL + 菜单 + 版本 {v_new})")
    print("=" * 70)
    dm_content = os.path.join(work, "dm_content")
    dm_out = os.path.join(work, "dm_out")
    if os.path.exists(dm_content): shutil.rmtree(dm_content)
    if os.path.exists(dm_out): shutil.rmtree(dm_out)
    os.makedirs(dm_content); os.makedirs(dm_out)
    for f in os.listdir(probe_dm):
        if f.endswith(".manifest") or f.endswith(".pkgdef"):
            continue
        shutil.copy2(os.path.join(probe_dm, f), os.path.join(dm_content, f))
    for fn, h in sql_hash.items():
        out = os.path.join(dm_content, h)
        if not os.path.exists(out):
            with open(out, "wb") as f:
                f.write(sql_norm[fn])
    menu_out = os.path.join(dm_content, menu_sha)
    if not os.path.exists(menu_out):
        with open(MENU_SRC, "rb") as f:
            menu_data = f.read()
        with open(menu_out, "wb") as f:
            f.write(menu_data)
    print(f"  内容文件: 壳 {len(os.listdir(dm_content)) - len(target_names) - 1} + SQL {len(target_names)} + 菜单 1")

    # manifest: 版本 + 菜单哈希 + 增删 SQL 项
    mtext = re.sub(r'(<Package[^>]*?Version=")[0-9.]+(")',
                   lambda m: m.group(1) + v_new + m.group(2), dm_man, count=1, flags=re.S)
    mpat = re.compile(r'(<ResourceItem FilePath="StartScript\\menu\.sql"[^>]*HashCode=")[0-9A-Fa-f]{40}(")')
    if mpat.search(mtext):
        mtext = mpat.sub(lambda m: m.group(1) + menu_sha + m.group(2), mtext, count=1)
        print("  [OK] manifest menu.sql HashCode 已更新")
    else:
        print("  [X] manifest 找不到 menu.sql 框架项 (需人工核查)")
        FAIL += 1

    def make_m_item(name, h):
        fp = "StartScript" + "\\" + name
        return ('    <ResourceItem FilePath="' + fp + '" IsIgnoreError="false" HashCode="' + h +
                '" OpeType="AddOrUpdate" Type="SqlScript">\r\n'
                '      <SetupDirectory>\r\n'
                '        <string>StartScript</string>\r\n'
                '      </SetupDirectory>\r\n'
                '    </ResourceItem>')
    for old in remove_set:
        pat = re.compile(r'\r?\n\s*<ResourceItem FilePath="' + re.escape("StartScript\\" + old) + r'"[^>]*>.*?</ResourceItem>', re.S)
        mtext, n = pat.subn("", mtext, count=1)
        check(n == 1, "manifest 移除 " + old)
    if add_set:
        blocks = "\r\n".join(make_m_item(fn, sql_hash[fn]) for fn in add_set)
        cnt = mtext.count("  </Resource>")
        check(cnt == 1, "manifest </Resource> 闭合唯一")
        mtext = mtext.replace("  </Resource>", blocks + "\r\n  </Resource>", 1)
    # 存量 SQL 内容有变更时, manifest 的 HashCode 必须一并刷新;
    # 只写新内容文件不换引用 ⇒ 包内发的仍是旧版本 (2026-10-20 实测 22 个文件中招).
    changed_h = 0
    for fn in target_names:
        pat = re.compile(r'(<ResourceItem FilePath="' + re.escape("StartScript\\" + fn) +
                         r'"[^>]*HashCode=")[0-9A-Fa-f]{40}(")')
        mtext, n = pat.subn(lambda m: m.group(1) + sql_hash[fn] + m.group(2), mtext, count=1)
        if n:
            changed_h += 1
    print(f"  [OK] manifest SQL HashCode 已按内容刷新 {changed_h} 个")
    write_utf8(os.path.join(dm_out, "app.manifest"), mtext)

    ms_sql = set(re.findall(r'FilePath="StartScript' + re.escape("\\") + r'([^"]+)"', mtext))
    check(set(target_names) <= ms_sql, f"{len(target_names)} 个 SQL 全部在 manifest StartScript")
    bad_ref = []
    for fn in target_names:
        m = re.search(r'FilePath="StartScript' + re.escape("\\" + fn) + r'"[^>]*HashCode="([0-9A-Fa-f]{40})"', mtext)
        if not m or m.group(1).upper() != sql_hash[fn]:
            bad_ref.append(fn)
    check(not bad_ref, "manifest SQL 哈希全部指向源内容" + (f" (不符: {bad_ref[:3]})" if bad_ref else ""))
    check('HashCode="' + menu_sha + '"' in mtext, "manifest 含 menu.sql 新哈希")

    # pkgdef: 版本 + 删 SystemParameter + 增删 CommonFile SqlScript + SQLSERVER/GO
    ptext = re.sub(r'<Version>[0-9.]+</Version>', "<Version>" + v_new + "</Version>", dm_pkg, count=1)
    ptext, n = re.subn(r'<SqlScript[^>]*ComponentPath="\.\.' + re.escape("\\Sql\\SystemParameter.sql") +
                       r'"[^>]*>.*?</SqlScript>\r?\n?', "", ptext, count=1, flags=re.S)
    if n: print("  [OK] pkgdef 已删除 SystemParameter 悬空引用")

    def make_p_sql(name):
        return ('        <SqlScript Target="CompileAndPackage" ComponentPath="..' + "\\CommonFile\\" + name +
                '" SqlSyntaxType="SQLSERVER" Assertion="GO" Seq="0" Id="' + name +
                '" UniqueScope="ISV" VerRule="ByContent" Level="0" Name="' + name + '">' + name + '</SqlScript>')
    for old in remove_set:
        pat = re.compile(r'<SqlScript[^>]*ComponentPath="\.\.' + re.escape("\\CommonFile\\" + old) + r'"[^>]*>.*?</SqlScript>\r?\n?')
        ptext, n = pat.subn("", ptext, count=1)
        check(n == 1, "pkgdef 移除 " + old)
    # 只统计 <SqlScript ...> 元素 (CommonFile 还有 dym/dymx/wb/cv 元数据组件, 不能算进 SQL 集)
    existing_common = set(re.findall(r'<SqlScript[^>]*ComponentPath="\.\.' + re.escape("\\CommonFile\\") + r'([^"]+)"', ptext))
    add_p = sorted(set(target_names) - existing_common)
    if add_p:
        lines = "\r\n".join(make_p_sql(fn) for fn in add_p)
        dep_pat = re.compile(r'(<DependentDataScript Seq="0">\r\n      <Scripts) />')
        m2 = dep_pat.search(ptext)
        if m2:
            ptext = dep_pat.subn(lambda m: m.group(1) + '>\r\n' + lines + '\r\n      </Scripts>', ptext, count=1)[0]
            print(f"  [OK] pkgdef DependentDataScript 已加入 {len(add_p)} 个 SqlScript")
        else:
            # 若 DependentDataScript 已非空 <Scripts>...</Scripts>, 插到 </Scripts> 前
            marker = "      </Scripts>\r\n    </DependentDataScript>"
            if marker in ptext:
                ptext = ptext.replace(marker, lines + "\r\n" + marker, 1)
                print(f"  [OK] pkgdef DependentDataScript 已插入 {len(add_p)} 个 SqlScript")
            else:
                print("  [X] 找不到 DependentDataScript Scripts 闭合点 (需人工核查)")
                FAIL += 1
    # 存量声明统一 SQLSERVER/GO
    COMMON_PAT = re.compile(
        r'(<SqlScript[^>]*ComponentPath="\.\.' + re.escape("\\CommonFile\\") + r'[^"]*"[^>]*?SqlSyntaxType=")KSQL(" Assertion=")Semicolon(")')
    ptext, decl_n = COMMON_PAT.subn(r'\g<1>SQLSERVER\g<2>GO\g<3>', ptext)
    write_utf8(os.path.join(dm_out, "app.pkgdef"), ptext)

    pp_common = set(re.findall(r'<SqlScript[^>]*ComponentPath="\.\.' + re.escape("\\CommonFile\\") + r'([^"]+)"', ptext))
    check(pp_common == set(target_names), f"pkgdef CommonFile SQL 名称集 == 目标集 ({len(pp_common)})")
    check("SystemParameter" not in ptext, "pkgdef 不再含 SystemParameter")
    ksql_cnt = len(re.findall(r'SqlSyntaxType="KSQL" Assertion="Semicolon"', ptext))
    check(ksql_cnt == len(FRAMEWORK_SQLS), f"框架 KSQL/Semicolon = {ksql_cnt} (期望 {len(FRAMEWORK_SQLS)})")
    sv_cnt = len(re.findall(r'SqlSyntaxType="SQLSERVER" Assertion="GO"', ptext))
    check(sv_cnt == len(target_names), f"CommonFile SQLSERVER/GO = {sv_cnt} (期望 {len(target_names)})")

    # --- 元数据对象: manifest ResourceItem(Metadata) + pkgdef BusinessObject + 内容文件 ---
    # 只适用于"BOS 里还没有、或内容被手改过"的对象 (dym/dymx)。安装引擎按 .dym 里的
    # TablePK/SQLData/PreInsertData 落 T_META_* 行, 与 BOS 导出包走同一条路。
    if meta_plan:
        m_items, p_items = [], []
        for name, src, h in meta_plan:
            shutil.copy2(src, os.path.join(dm_content, h))
            # 幂等: 先删同名旧项
            mpat_m = re.compile(r'\r?\n\s*<ResourceItem FilePath="' +
                                re.escape("BusinessObjectCollection\\" + name) +
                                r'"[^>]*>.*?</ResourceItem>', re.S)
            mtext, _ = mpat_m.subn("", mtext, count=1)
            ppat = re.compile(r'\r?\n\s*<BusinessObject[^>]*Id="' + re.escape(name) +
                              r'"[^>]*>.*?</BusinessObject>', re.S)
            ptext, _ = ppat.subn("", ptext, count=1)
            m_items.append(
                '    <ResourceItem FilePath="BusinessObjectCollection' + "\\" + name +
                '" IsIgnoreError="false" HashCode="' + h +
                '" OpeType="AddOrUpdate" Type="Metadata">\r\n'
                '      <SetupDirectory>\r\n'
                '        <string>BusinessObjectCollection</string>\r\n'
                '      </SetupDirectory>\r\n'
                '    </ResourceItem>')
            btype = "Meta" if name.lower().endswith(".dym") else "LanguageRes"
            p_items.append(
                '    <BusinessObject Target="CompileAndPackage" Id="' + name +
                '" Status="Updated" ComponentPath="..' + "\\CommonFile\\" + name +
                '" Type="' + btype + '">' + name + '<SubComponentPaths /></BusinessObject>')
        cnt = mtext.count("  </Resource>")
        check(cnt == 1, "manifest </Resource> 闭合唯一 (元数据)")
        mtext = mtext.replace("  </Resource>", "\r\n".join(m_items) + "\r\n  </Resource>", 1)
        check("</BusinessObjects>" in ptext, "pkgdef 有 <BusinessObjects> 闭合")
        ptext = ptext.replace("</BusinessObjects>", "\r\n".join(p_items) + "\r\n  </BusinessObjects>", 1)
        write_utf8(os.path.join(dm_out, "app.manifest"), mtext)
        write_utf8(os.path.join(dm_out, "app.pkgdef"), ptext)
        for name, src, h in meta_plan:
            check('HashCode="' + h + '"' in mtext, "manifest 引用元数据 " + name)
            check('Id="' + name + '"' in ptext, "pkgdef 声明元数据 " + name)
        print(f"  [OK] 元数据对象 {len(meta_plan)} 个已挂入 manifest/pkgdef")

    # 孤儿清理
    ref_hashes = set(re.findall(r'HashCode="([0-9A-Fa-f]{40})"', mtext))
    orphan = [f for f in os.listdir(dm_content) if f.upper() not in ref_hashes]
    for f in orphan:
        os.remove(os.path.join(dm_content, f))
    check(len(os.listdir(dm_content)) == len(ref_hashes),
          f"DM 内容文件数 = {len(os.listdir(dm_content))} vs 清单引用 {len(ref_hashes)} (孤儿清 {len(orphan)})")

    # ============================================================
    # 阶段2: AM (补/换 DLL + 升版本)
    # ============================================================
    print("\n" + "=" * 70)
    print(f"阶段2: 准备 AM (DLL {dll_hash[:8]} + 版本 {v_new})")
    print("=" * 70)
    am_out = os.path.join(work, "am_out")
    if os.path.exists(am_out): shutil.rmtree(am_out)
    os.makedirs(am_out)
    shutil.copy2(DLL_DEPLOY, os.path.join(am_out, dll_hash))

    am_man = read_utf8(os.path.join(probe_am, "app.manifest"))
    am_man = re.sub(r'(<Package[^>]*?Version=")[0-9.]+(")',
                    lambda m: m.group(1) + v_new + m.group(2), am_man, count=1, flags=re.S)
    dll_item = ('  <Resource>\r\n'
                '    <ResourceItem FilePath="BIN' + "\\" + DLL_NAME + '" IsIgnoreError="false" HashCode="' + dll_hash +
                '" OpeType="AddOrUpdate" Type="ContentFile">\r\n'
                '      <SetupDirectory />\r\n'
                '    </ResourceItem>\r\n'
                '  </Resource>')
    if '<Resource />' in am_man:
        am_man, n = re.subn(r'<Resource />', lambda m: dll_item, am_man, count=1)
        check(n == 1, "AM manifest 空 <Resource /> -> 加入 DLL")
    elif re.search(r'<ResourceItem[^>]*FilePath="BIN' + re.escape("\\" + DLL_NAME) + r'"', am_man):
        am_man = re.sub(r'(<ResourceItem[^>]*FilePath="BIN' + re.escape("\\" + DLL_NAME) +
                        r'"[^>]*HashCode=")[0-9A-Fa-f]{40}(")',
                        lambda m: m.group(1) + dll_hash + m.group(2), am_man, count=1)
        print("  [OK] AM manifest 已有 DLL 项, HashCode 已更新")
    else:
        print("  [X] AM manifest 既无空 <Resource /> 也无 DLL 项 (需人工核查)")
        FAIL += 1
    # 孤儿清理 (旧 DLL 内容文件移除)
    am_refs = set(re.findall(r'HashCode="([0-9A-Fa-f]{40})"', am_man))
    for f in os.listdir(am_out):
        if f in ("app.manifest", "app.pkgdef"):
            continue
        if f.upper() not in am_refs:
            os.remove(os.path.join(am_out, f))
    write_utf8(os.path.join(am_out, "app.manifest"), am_man)

    am_pkg = read_utf8(os.path.join(probe_am, "app.pkgdef"))
    am_pkg = re.sub(r'<Version>[0-9.]+</Version>', "<Version>" + v_new + "</Version>", am_pkg, count=1)
    kd = ('  <Resources>\r\n'
          '    <KDComponent xsi:type="ConentComponent">\r\n'
          '      <Target>CompileAndPackage</Target>\r\n'
          '      <Name>' + DLL_NAME + '</Name>\r\n'
          '      <ComponentPath>..\\CommonFile\\' + DLL_NAME + '</ComponentPath>\r\n'
          '      <Type>ContentFile</Type>\r\n'
          '      <OpeType>AddOrUpdate</OpeType>\r\n'
          '      <IsSign>false</IsSign>\r\n'
          '      <IsIgnoreError>false</IsIgnoreError>\r\n'
          '      <OutputPath>BIN</OutputPath>\r\n'
          '      <CopyToPaths />\r\n'
          '    </KDComponent>\r\n'
          '  </Resources>')
    last = am_pkg.rfind('<Resources />')
    if last > -1:
        am_pkg = am_pkg[:last] + kd + am_pkg[last + len('<Resources />'):]
        print("  [OK] AM pkgdef <Resources /> -> KDComponent")
    elif ('KDComponent' in am_pkg and DLL_NAME in am_pkg):
        print("  [OK] AM pkgdef 已有 DLL KDComponent, 仅升版本")
    else:
        print("  [X] AM pkgdef 定位 KDComponent 失败 (需人工核查)")
        FAIL += 1
    write_utf8(os.path.join(am_out, "app.pkgdef"), am_pkg)
    check('HashCode="' + dll_hash + '"' in am_man, "AM manifest DLL HashCode = " + dll_hash[:8])

    # ============================================================
    # 阶段3-4: makecab + composite
    # ============================================================
    print("\n" + "=" * 70)
    print(f"阶段3: makecab (AM + DM) 版本 {v_new}")
    print("=" * 70)
    out_dir = os.path.join(work, "out")
    os.makedirs(out_dir, exist_ok=True)

    def build_cab(entries, ddf_name, cab_name):
        ddf_path = os.path.join(work, ddf_name)
        return makecab(entries, ddf_path, out_dir, cab_name)

    am_entries = [
        '"' + os.path.join(am_out, "app.manifest") + '" "app.manifest"',
        '"' + os.path.join(am_out, "app.pkgdef") + '" "app.pkgdef"',
        '"' + os.path.join(am_out, dll_hash) + '" "' + dll_hash + '"',
    ]
    am_cab = build_cab("\r\n".join(am_entries) + "\r\n", "am.ddf", "am.cab")
    print("  AM CAB:", os.path.getsize(am_cab), "bytes")

    dm_entries = ['"' + os.path.join(dm_out, "app.manifest") + '" "app.manifest"',
                  '"' + os.path.join(dm_out, "app.pkgdef") + '" "app.pkgdef"']
    for hf in sorted(os.listdir(dm_content)):
        dm_entries.append('"' + os.path.join(dm_content, hf) + '" "' + hf + '"')
    dm_cab = build_cab("\r\n".join(dm_entries) + "\r\n", "dm.ddf", "dm.cab")
    print("  DM CAB:", os.path.getsize(dm_cab), "bytes, 条目数", len(dm_entries))

    am_hash, dm_hash = sha1_file(am_cab), sha1_file(dm_cab)
    print(f"\n  子包哈希: AM {am_hash[:8]} / DM {dm_hash[:8]}")

    comp_content = os.path.join(work, "comp_content")
    os.makedirs(comp_content, exist_ok=True)
    shutil.copy2(am_cab, os.path.join(comp_content, am_hash))
    shutil.copy2(dm_cab, os.path.join(comp_content, dm_hash))

    def patch_comp(text, tag):
        # composite manifest 用属性形式 <Package ... Version="...">, pkgdef 用元素形式 <Version>...</Version>
        text = re.sub(r'(<Package[^>]*?Version=")[0-9.]+(")',
                      lambda m: m.group(1) + v_new + m.group(2), text, count=1, flags=re.S)
        text = re.sub(r'<Version>[0-9.]+</Version>', "<Version>" + v_new + "</Version>", text, count=1)
        text = re.sub(r'程序集包\.[0-9.]+\.kdpkg', "程序集包." + v_new + ".kdpkg", text)
        text = re.sub(r'元数据包\.[0-9.]+\.kdpkg', "元数据包." + v_new + ".kdpkg", text)
        def repl(resm):
            b = resm.group(0)
            fp = re.search(r'FilePath="([^"]+)"', b).group(1)
            if fp.startswith("程序集包."):
                b = re.sub(r'HashCode="[0-9A-Fa-f]{40}"', 'HashCode="' + am_hash + '"', b, count=1)
            elif fp.startswith("元数据包."):
                b = re.sub(r'HashCode="[0-9A-Fa-f]{40}"', 'HashCode="' + dm_hash + '"', b, count=1)
            return b
        return re.sub(r'<ResourceItem[^>]*>.*?</ResourceItem>', repl, text, flags=re.S)

    comp_out = os.path.join(work, "comp_out")
    os.makedirs(comp_out, exist_ok=True)
    cp_text = patch_comp(read_utf8(os.path.join(probe_comp, "app.pkgdef")), "pkgdef")
    cm_new = patch_comp(read_utf8(os.path.join(probe_comp, "app.manifest")), "manifest")
    write_utf8(os.path.join(comp_out, "app.pkgdef"), cp_text)
    write_utf8(os.path.join(comp_out, "app.manifest"), cm_new)
    check('HashCode="' + am_hash + '"' in cp_text, "composite 引用新 AM 哈希")
    check('HashCode="' + dm_hash + '"' in cp_text, "composite 引用新 DM 哈希")
    check(('程序集包.' + v_new + '.kdpkg') in cp_text, f"composite 子包名 .{v_new}")

    comp_entries = ['"' + os.path.join(comp_out, "app.manifest") + '" "app.manifest"',
                    '"' + os.path.join(comp_out, "app.pkgdef") + '" "app.pkgdef"',
                    '"' + os.path.join(comp_content, am_hash) + '" "' + am_hash + '"',
                    '"' + os.path.join(comp_content, dm_hash) + '" "' + dm_hash + '"']
    comp_cab = build_cab("\r\n".join(comp_entries) + "\r\n", "comp.ddf", "comp.cab")
    print("  composite CAB:", os.path.getsize(comp_cab), "bytes")

    # ============================================================
    # 阶段5: 验证
    # ============================================================
    print("\n" + "=" * 70)
    print("阶段5: 验证三个包 (expand + 哈希自洽)")
    print("=" * 70)
    def verify_cab(cab, tag):
        tmp = os.path.join(work, "verify_" + tag)
        expand_cab(cab, tmp)
        files = set(os.listdir(tmp))
        check("app.manifest" in files and "app.pkgdef" in files, f"{tag} 含 app.manifest/app.pkgdef")
        bad = [f for f in files if not f.endswith((".manifest", ".pkgdef")) and sha1_file(os.path.join(tmp, f)) != f.upper()]
        for f in bad:
            print("      [X] 哈希不符: " + f)
        check(not bad, f"{tag} 内容文件哈希全部自洽 (共 {len(files) - 2} 个)")
        refs = set(re.findall(r'HashCode="([0-9A-Fa-f]{40})"', read_utf8(os.path.join(tmp, "app.manifest"))))
        miss = refs - files
        check(not miss, f"{tag} 清单引用全部可解出 (缺失 {len(miss)})")
    verify_cab(am_cab, "am")
    verify_cab(dm_cab, "dm")
    verify_cab(comp_cab, "comp")

    # ============================================================
    # 阶段6: 交付
    # ============================================================
    # 壳本身常放在 <包>\安装包\ 下 —— 此时直接交付到那里, 不再套一层 安装包\
    shell_dir = os.path.dirname(os.path.abspath(shell))
    if args.out:
        out_root = args.out
    elif os.path.basename(shell_dir.rstrip("\\/")) == "安装包":
        out_root = shell_dir
    else:
        out_root = os.path.join(shell_dir, "安装包")
    os.makedirs(out_root, exist_ok=True)
    os.makedirs(os.path.join(out_root, "AM"), exist_ok=True)
    os.makedirs(os.path.join(out_root, "DM"), exist_ok=True)
    deliver = [
        (am_cab, os.path.join(out_root, "AM", "程序集包." + v_new + ".kdpkg")),
        (dm_cab, os.path.join(out_root, "DM", "元数据包." + v_new + ".kdpkg")),
        (comp_cab, os.path.join(out_root, pkg_name + "." + v_new + ".kdpkg")),
    ]
    for src, dst in deliver:
        shutil.copy2(src, dst)
        print("  交付:", dst, os.path.getsize(dst), "bytes")
    # 伴随文件 pdb.cab/xml.cab: 从旧版本同名 AM 复制
    for ext in ("pdb.cab", "xml.cab"):
        for v in (v_cur,):
            s = os.path.join(out_root, "AM", "程序集包." + v + "." + ext)
            if os.path.exists(s):
                shutil.copy2(s, os.path.join(out_root, "AM", "程序集包." + v_new + "." + ext))
                print("  交付: 程序集包." + v_new + "." + ext, os.path.getsize(s), "bytes")
                break

    print()
    if FAIL:
        print(f"!! 存在 {FAIL} 个检查失败, 请勿直接部署!")
        sys.exit(1)
    print("全部检查通过, 新包可部署。")

if __name__ == "__main__":
    main()
