# Vendored packages

`xlsx-0.20.3.tgz` is SheetJS Community Edition 0.20.3 (Apache-2.0), used only to read Excel and ODS files.

- **Source:** https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz, the maker's own site. Do not replace it with `npm install xlsx`: the copy on npm is 0.18.5, which has CVE-2023-30533 and CVE-2024-22363 (fixed in 0.19.3 and 0.20.2).
- **SHA-512:** `oLDq3jw7AcLqKWH2AhCpVTZl8mf6X2YReP+Neh0SJUzV/BdZYjth94tG5toiMB1PPrYtxOCfaoUCkvtuH+3AJA==`, also in `package-lock.json`, so `npm ci` refuses any other file.
- **To update:** read https://cdn.sheetjs.com/advisories/ first, download the new version here, then run `npm install --save-exact file:vendor/xlsx-<version>.tgz` in `backend`.

## no-canvas

`no-canvas` is an empty package with the name `@napi-rs/canvas`. It holds no code.

- **Why:** `pdfjs-dist` (pinned to 6.5.438, reads the text of PDF files) asks for `@napi-rs/canvas`, a native program for drawing pages as pictures. OroConnect only reads text, so it is not needed and was not approved. `package.json` puts this empty package in its place, both as a dependency and under `overrides`.
- **When updating pdfjs-dist:** read its release notes and advisories, set the exact version, give this package the version that pdfjs-dist asks for, and run `tests/masterlistPdf.test.ts` and `tests/masterlistPdfHttp.test.ts`.
