# Changelog

All notable changes to local-docs-ai are listed here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-11

### Added

- First version: `index`, `ask`, `search`, `list`, `serve` and `check` commands.
- Reads `.txt`, `.md`, `.csv`, `.tsv`, `.html`, `.docx`, and `.pdf` through `pdftotext`.
- Word search with Arabic normalization and light stemming; optional embeddings from Ollama or any OpenAI-compatible server.
- Answers cite the file, the place in the file and the passage; "not found in your documents" instead of a guess.
- Model servers that are not on this machine are refused unless `--allow-lan` or `--allow-remote` is given.
- Local web page with a JSON API; a token is required when it listens on other addresses.
- `serve` behind a reverse proxy with HTTPS: the page's own address is accepted over `http` and `https`, and `--public-origin <url>` (repeatable) allows the address users open. Other origins are still refused.
- When the embedding server does not answer, `search`, `ask` and `serve` use word search only and say why (`embeddingError`); `--no-embed` skips the embedding server for `search`, `ask` and `serve` too.
- Answers keep list numbers ("1.", "2)") and are not split after short forms such as "Dr.", "e.g.", "i.e." and "No.", or before a lower-case word.
- Word outline levels 0 to 8 mark headings; level 9 is body text.
- The web page labels the question and token fields, marks Arabic text with `lang="ar"`, and names the token button.
- The version is read from `package.json`.
- The vendored `src/vendor/arabic-kit/text.js` is a byte-for-byte copy of arabic-kit v0.1.2, checked by a sha256 test.
- CI runs on Ubuntu, Windows and macOS with Node.js 22 and 24.
