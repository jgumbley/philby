# OCR

The [shared OCR tool](../Makefile) extracts English text from one complete local PDF, PNG or JPEG. Recognition uses `scribe.js-ocr` and the installed English model from `@tesseract.js-data/eng` without downloading models.

Without `OUTPUT`, `ocr` writes plain text to stdout. With `OUTPUT`, it creates that text file exclusively and fails if the destination already exists. Text keeps repeated lines and blank pages. Pages are separated by a newline, a form-feed character and another newline (`\n\f\n`). Progress and errors go to stderr. Failures, including a document with no extracted text, return nonzero.

PDF import extracts existing native text. Recognition uses Scribe's `autoShallow` page selection to OCR scanned pages within mixed documents while retaining ordinary native-text pages. Existing invisible OCR text is reprocessed by default. This does not extract text from small embedded images within otherwise native-text pages. Page classification and recognition are heuristic; inspect important results against the source.

Capture a screenshot or finish downloading/exporting a PDF before invoking OCR. Existing `browser-run` can perform the application-specific browser operation; OCR reads the resulting local file. It does not manage browser downloads.

Each invocation runs one process with two OCR workers and releases Scribe resources when it finishes or fails. Model decompression uses a disposable scratch directory that is cleaned up, leaving no model cache in the caller's directory. There is no daemon, service frame, socket or configured execution deadline.

Scribe is licensed under AGPL-3.0; its native canvas dependency is MIT-licensed. See the installed packages for their license texts. The [Scribe guide](https://github.com/scribeocr/scribe.js/blob/master/docs/guide.md) documents the underlying API.

## Pending Linux verification

Run the [module diagnostic](Makefile) and [repository tests](../../Makefile) on Linux. Confirm native canvas rendering and local English assets, then check extraction against known text in public or disposable fixtures.

- Verify PNG, JPEG and native, scanned and mixed PDFs offline. Check page order, separators, blank pages and repeated lines.
- Check paths containing spaces. Reusing an output path must fail and leave the file unchanged. Missing, unsupported and malformed input must fail visibly with a nonzero exit status.
- Check that success and failure both release workers, remove scratch files and leave no model cache in the caller's directory.
- Capture a screenshot or finish a PDF download from a disposable public page through the [browser tool](../browser/README.md). Extract text from the completed local file.

Record the revision, distribution, architecture, Node and GNU Make versions, exit statuses, missing prerequisites and brief results. Omit document contents, private URLs and credentials.
