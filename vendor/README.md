# 本機同源 `PDF.js` 套件與繁體中文 `cmaps/` 放置說明

為確保臺灣銀行對保單與學校系統 PDF 之繁體中文（`CIDFont` / `UniCNS-UTF16-H`）在所有瀏覽器與行動裝置皆能 **100% 精準萃取不亂碼**，請將 `pdfjs-dist@3.11.174` 的以下檔案放入 `frontend/vendor/pdfjs/` 目錄：

```text
vendor/pdfjs/
├── pdf.min.js              # 取自 pdfjs-dist@3.11.174/legacy/build/pdf.min.js
├── pdf.worker.min.js       # 取自 pdfjs-dist@3.11.174/legacy/build/pdf.worker.min.js
├── cmaps/                  # 完整複製 pdfjs-dist@3.11.174/cmaps/ 內所有 .bcmap 檔（必備！）
└── standard_fonts/         # 完整複製 pdfjs-dist@3.11.174/standard_fonts/ 目錄（必備！）
```

### 快速下載與複製指令（本機有 Node.js / npm 時）

```powershell
# 在暫存目錄下載 pdfjs-dist@3.11.174
mkdir "$env:TEMP\pdfjs_dl" -Force
cmd /c "cd /d `"$env:TEMP\pdfjs_dl`" && npm init -y && npm install pdfjs-dist@3.11.174"

# 複製所需檔案至專案 vendor/pdfjs/
$src = "$env:TEMP\pdfjs_dl\node_modules\pdfjs-dist"
$dst = "f:\Antigravity\PDF\loan_upload\frontend\vendor\pdfjs"
New-Item -ItemType Directory -Force -Path $dst | Out-Null
Copy-Item "$src\legacy\build\pdf.min.js","$src\legacy\build\pdf.worker.min.js" $dst -Force
Copy-Item "$src\cmaps" "$dst\cmaps" -Recurse -Force
Copy-Item "$src\standard_fonts" "$dst\standard_fonts" -Recurse -Force
```
