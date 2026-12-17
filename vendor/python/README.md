# vendor\python —— 随包 Python 运行时

> 2026-12-03。`run_python` 是独立版比 pwsh 好用的执行面（代码不经过 shell，引号/中文/JSON 不用转义两次），
> 客户机没装 Python 也得能跑，所以随包带一份。

## 这是什么

| 项 | 值 |
| --- | --- |
| 运行时 | **Python 3.12.10** embeddable（官方 `python-3.12.10-embed-amd64.zip`） |
| 入口 | `python.exe` |
| 装后体积 | 66.8 MB |
| 预装包 | pip 26.3 · openpyxl 3.1.5 · python-docx 1.2.0 · python-pptx 1.0.2 · Pillow 13.0.0 · lxml 6.2.1 · XlsxWriter 3.3.5 · typing_extensions |

`run_python` 的候选顺序（`src\core\run-python.mjs` 的 `pythonCandidates()`）：
**随包 → 系统 `python` → `py -3`**。随包这份在，客户就算没装 Python 也能跑。

## 重建

1. 下 `python-3.12.10-embed-amd64.zip` 解到 `vendor\python\`；
2. 改 `python312._pth` 为：
   ```
   python312.zip
   .
   Lib\site-packages

   import site
   ```
3. **不要用嵌包 pip 装包**（实测单装 openpyxl 150 s 没完成，resolver 空转）。用系统 Python 下 wheel 再手工解：
   ```powershell
   $w = 'vendor\python\.wheels'
   python -m pip download --only-binary :all: --no-deps -d $w openpyxl et_xmlfile python-docx python-pptx XlsxWriter typing_extensions
   python -m pip download --only-binary :all: --no-deps --platform win_amd64 --python-version 3.12 --implementation cp --abi cp312 -d $w lxml pillow
   Get-ChildItem "$w\*.whl" | ForEach-Object { python -m zipfile -e $_.FullName 'vendor\python\Lib\site-packages' }
   ```
   `typing_extensions` 不能漏（python-docx 1.2.0 要它）。
4. 删 `.wheels` / `.tmp`；验证：
   ```powershell
   vendor\python\python.exe -c "import openpyxl,docx,pptx,PIL,lxml;print('py ok')"
   ```

## 进包路径

- `copy('vendor','vendor')` 自动进 `dist\`；封条已排除 `vendor/python/`；
- Inno 递归带，**不用改 `SeeAct.iss`**；
- `.gitignore` 忽略本目录内容，只放行 `README.md` 与 `LICENSE.txt`。

## 许可

Python 3.12 的 PSF License 全文在本目录 `LICENSE.txt`（embeddable 自带，随包分发）。
预装第三方包的许可（MIT / BSD）见各自 `*.dist-info\LICENSE.txt`（随包保留）。
