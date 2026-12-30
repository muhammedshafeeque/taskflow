# Fonts for server-made PDFs

Invoices, credit notes, quotations and purchase orders made on the server (`src/modules/billing/pdf/simplePdf.ts`)
draw their text with these Noto Sans fonts, regular and bold (AUT-310):

- `NotoSans`: Latin, Greek, Cyrillic and currency signs such as ₹, €, £
- `NotoSansMalayalam`, `NotoSansDevanagari`, `NotoSansTamil`, `NotoSansArabic`

Only the letters a document uses are embedded in it. To add a script, put its `_400Regular.ttf` and `_700Bold.ttf`
here and add the family to `FAMILIES` in `simplePdf.ts`. `PDF_FONT_DIR` points the server at another folder.

The fonts are © The Noto Project Authors, under the SIL Open Font License 1.1 (`OFL.txt`).
