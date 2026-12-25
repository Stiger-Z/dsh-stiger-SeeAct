# -*- coding: utf-8 -*-
"""从一张「画布能正常显示」的现存单据 XML 当模板，按字段清单生成新单据的 FKERNELXML。

关键做法（踩了五轮才定下来的）：
  * 字符串级替换，**不**用 ElementTree 重新序列化（ET 会把 <EmptyText action="setnull"/> 写成
    <EmptyText />、改属性顺序、改自闭合写法，BOS 就不认了）；
  * 只替换两段：</HeadEntity>..</Elements> 的字段元素、</WaterMarkAppearance>..</Appearances> 的字段控件；
  * LayoutInfos 里所有 oid 保留模板原值。

用法：
  python gen_bill_xml.py --template db_rh.xml --fields fields.json --sheet "TopPlan(Flow)" \
      --form-id TAWI_MES_TOPPLAN --table TAWI_MES_TOPPLAN --out-dir out
产出：
  out/TAWI_MES_TOPPLAN.xml      写库用的 XML
  out/write_TAWI_MES_TOPPLAN.sql  UPDATE T_META_OBJECTTYPE ... + bump 版本 + 清缓存
  out/create_TAWI_MES_TOPPLAN.sql 建物理表
"""
import argparse
import collections
import json
import os
import re
import sys
import uuid
import xml.etree.ElementTree as ET

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

FIXED = ("FBILLNO", "FDOCUMENTSTATUS", "FID")
KIND = {"DATETIME": "DateTime", "DECIMAL": "Decimal", "INT": "Integer", "BIGINT": "Integer"}
ELEMTYPE = {"Text": 1, "Decimal": 2, "Integer": 3, "DateTime": 5}

# 布局：照模板实测的三列（Left / Top 起点），步长 27
COL = [(29, 88), (303, 34), (578, 34)]
STEP = 27


def load_template(path):
    raw = open(path, "rb").read()
    if raw[:2] in (b"\xff\xfe", b"\xfe\xff"):
        s = raw.decode("utf-16")
    else:
        s = raw.decode("utf-8", "replace")
    i, j = s.find("<FormMetadata"), s.find("</FormMetadata>")
    if i < 0 or j < 0:
        raise SystemExit("模板里找不到 <FormMetadata>…</FormMetadata>：%s" % path)
    return s[i:j + len("</FormMetadata>")]


def hexid():
    return uuid.uuid4().hex


def el_xml(kind, key, cap, must, tab):
    eid = hexid()
    ess = 'ElementType="%d" ElementStyle="0"' % ELEMTYPE[kind]
    mi = "<MustInput>1</MustInput>" if must else ""
    head = {
        "DateTime": "<ConditionType>2</ConditionType>"
                    "<PropertyName>{k}</PropertyName><FieldName>{k}</FieldName><FieldType>61</FieldType>",
        "Decimal": "<ConditionType>1</ConditionType><FieldScale>4</FieldScale><FieldPrecision>23</FieldPrecision>"
                   "<DisplayByReallyPrecision>True</DisplayByReallyPrecision><ZeroShow>1</ZeroShow>"
                   "<FireUpdateEvent>1</FireUpdateEvent><PropertyName>{k}</PropertyName><FieldName>{k}</FieldName>",
        "Integer": "<ConditionType>0</ConditionType><PropertyName>{k}</PropertyName><FieldName>{k}</FieldName>",
        "Text": "<ConditionType>0</ConditionType><PropertyName>{k}</PropertyName><FieldName>{k}</FieldName>",
    }[kind].format(k=key)
    body = (head + mi + "<ListTabIndex>%d</ListTabIndex><Name>%s</Name><Id>%s</Id><Key>%s</Key>"
            % (tab, cap, eid, key))
    return "<%sField %s>%s</%sField>" % (kind, ess, body, kind), eid


def ap_xml(kind, key, cap, left, top, tab, eid):
    ess = 'ElementType="%d" ElementStyle="1"' % ELEMTYPE[kind]
    if kind == "DateTime":
        head = ('<EmptyText action="setnull"/><Key>%s</Key><Mask>yyyy-MM-dd HH:mm:ss</Mask>'
                '<DisplayFormatString>yyyy-MM-dd HH:mm:ss</DisplayFormatString>' % key)
    elif kind == "Integer":
        head = "<Key>%s</Key>" % key
    else:
        head = '<EmptyText action="setnull"/><Key>%s</Key>' % key
    body = (head + "<ListDefaultWidth>100</ListDefaultWidth><ZOrderIndex>%d</ZOrderIndex>"
            "<Tabindex>%d</Tabindex><Left>%d</Left><Top>%d</Top><LabelWidth>92</LabelWidth>"
            "<Width>260</Width><Visible>1023</Visible><VisibleExt>100</VisibleExt>"
            "<Caption>%s</Caption><Id>%s</Id>" % (tab - 1, tab + 7, left, top, cap, eid))
    return "<%sFieldAppearance %s>%s</%sFieldAppearance>" % (kind, ess, body, kind)


def positions(n):
    per = [12, 12, 12]
    out, idx = [], 0
    for ci, (left, topv) in enumerate(COL):
        for k in range(per[ci]):
            if idx >= n:
                return out
            out.append((left, topv + k * STEP))
            idx += 1
    while len(out) < n:                      # 超过 36 个字段时接第四列
        out.append((853, 34 + (len(out) - 36) * STEP))
    return out


def build(tmpl, rows, form_id, table, name):
    fblock = re.search(r"<Form\b.*?</Form>", tmpl, re.S)
    if not fblock:
        raise SystemExit("模板里找不到 <Elements><Form>…</Form>，确认是从 T_META_OBJECTTYPE.FKERNELXML 导出的")
    tmpl_form = re.search(r"<Id>([^<]+)</Id>", fblock.group(0)).group(1)
    tmpl_name = re.search(r"<Name>([^<]*)</Name>", fblock.group(0)).group(1)
    tmpl_table = re.search(r"<TableName>([^<]*)</TableName>", tmpl).group(1)

    els, aps = [], []
    pos = positions(len(rows))
    for i, r in enumerate(rows):
        key = r["key"].strip()
        cap = r["name"].strip()
        must = (r.get("must") or "").strip().upper() == "M"
        kind = KIND.get((r.get("type") or "").strip().upper(), "Text")
        e, eid = el_xml(kind, key, cap, must, i + 4)
        els.append(e)
        left, top = pos[i]
        aps.append(ap_xml(kind, key, cap, left, top, i + 4, eid))

    x = tmpl
    x = x.replace("<Id>%s</Id>" % tmpl_form, "<Id>%s</Id>" % form_id, 1)
    x = x.replace("<Name>%s</Name>" % tmpl_name, "<Name>%s</Name>" % name, 1)
    x = x.replace("<TableName>%s</TableName>" % tmpl_table, "<TableName>%s</TableName>" % table, 1)
    a = x.find("</HeadEntity>") + len("</HeadEntity>")
    x = x[:a] + "".join(els) + x[x.find("</Elements>"):]
    a = x.find("</WaterMarkAppearance>") + len("</WaterMarkAppearance>")
    x = x[:a] + "".join(aps) + x[x.find("</Appearances>"):]
    x = re.sub(r"(<FormAppearance[^>]*>.*?<Caption>)[^<]*(</Caption>)",
               r"\g<1>%s\g<2>" % name, x, count=1, flags=re.S)
    ET.fromstring(x)                          # 自检：XML 必须能解
    return x


def sql_type(t):
    t = (t or "").upper()
    return {"DATETIME": "datetime NULL",
            "DECIMAL": "decimal(23,10) NULL",
            "INT": "int NULL",
            "BIGINT": "bigint NULL"}.get(t, "nvarchar(100) NULL")


def long_text(key):
    k = key.upper()
    if "WAFERIDLIST" in k:
        return "nvarchar(4000) NULL"
    if any(s in k for s in ("DESC", "RECIPE", "REMARK", "MEMO")):
        return "nvarchar(500) NULL"
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--template", required=True)
    ap.add_argument("--fields", required=True)
    ap.add_argument("--sheet", required=True)
    ap.add_argument("--form-id", required=True)
    ap.add_argument("--table", required=True)
    ap.add_argument("--db", default="ActivityCost")
    ap.add_argument("--out-dir", default=".")
    a = ap.parse_args()
    os.makedirs(a.out_dir, exist_ok=True)

    tmpl = load_template(a.template)
    fields = json.load(open(a.fields, encoding="utf-8"))
    rows = [r for r in fields[a.sheet] if (r.get("key") or "").strip().upper() not in FIXED]
    if not rows:
        raise SystemExit("sheet %s 里没有业务字段" % a.sheet)

    xml = build(tmpl, rows, a.form_id, a.table,
                a.form_id[5:] if a.form_id.startswith("TAWI_") else a.form_id)

    xp = os.path.join(a.out_dir, "%s.xml" % a.form_id)
    open(xp, "w", encoding="utf-8").write(xml)

    ticks_sql = ("DECLARE @t bigint = (SELECT DATEDIFF_BIG(MILLISECOND, '0001-01-01', GETDATE()) * 10000"
                 " + (DATEPART(MICROSECOND, GETDATE())/1000 % 10000));\n")
    wsql = ("SET NOCOUNT ON;\nUSE [%s];\n%s"
            "UPDATE T_META_OBJECTTYPE SET FKERNELXML = CAST(N'%s' AS xml) WHERE FID='%s';\n"
            "UPDATE T_META_OBJECTTYPE SET FVERSION=@t, FMAINVERSION=@t, FMODIFYDATE=GETDATE() WHERE FID='%s';\n"
            "DELETE FROM T_META_OBJECTTYPECACHE WHERE FID LIKE '%s%%';\n"
            "SELECT FID, LEN(CAST(FKERNELXML AS NVARCHAR(MAX))) xlen FROM T_META_OBJECTTYPE WHERE FID='%s';\n"
            % (a.db, ticks_sql, xml.replace("'", "''"), a.form_id, a.form_id, a.form_id, a.form_id))
    wp = os.path.join(a.out_dir, "write_%s.sql" % a.form_id)
    open(wp, "w", encoding="utf-8-sig").write(wsql)

    cols = ["    FID                 bigint        NOT NULL",
            "    FBILLNO             nvarchar(60)  NOT NULL",
            "    FDOCUMENTSTATUS     char(1)       NOT NULL"]
    for r in rows:
        k = r["key"].strip()
        cols.append("    %-20s %s" % (k, long_text(k) or sql_type(r.get("type"))))
    cols.append("    CONSTRAINT pk_%s PRIMARY KEY CLUSTERED (FID)" % a.table)
    csql = ("SET NOCOUNT ON;\nUSE [%s];\nGO\nIF OBJECT_ID('%s') IS NULL\nBEGIN\nCREATE TABLE %s (\n%s\n);\nEND\nGO\n"
            "SELECT name FROM sys.tables WHERE name='%s';\n"
            % (a.db, a.table, a.table, ",\n".join(cols), a.table))
    cp = os.path.join(a.out_dir, "create_%s.sql" % a.table)
    open(cp, "w", encoding="utf-8-sig").write(csql)

    cnt = collections.Counter(KIND.get((r.get("type") or "").upper(), "Text") for r in rows)
    print("字段 %d  %s" % (len(rows), dict(cnt)))
    print("  XML  %s  (%d 字符)" % (xp, len(xml)))
    print("  写库 %s" % wp)
    print("  建表 %s" % cp)


if __name__ == "__main__":
    main()
