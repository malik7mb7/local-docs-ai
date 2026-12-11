# Changelog

All notable changes to local-docs-ai are listed here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- First version: `index`, `ask`, `search`, `list`, `serve` and `check` commands.
- Reads `.txt`, `.md`, `.csv`, `.tsv`, `.html`, `.docx`, and `.pdf` through `pdftotext`.
- Word search with Arabic normalization and light stemming; optional embeddings from Ollama or any OpenAI-compatible server.
- Answers cite the file, the place in the file and the passage; "not found in your documents" instead of a guess.
- Model servers that are not on this machine are refused unless `--allow-lan` or `--allow-remote` is given.
- Local web page with a JSON API; a token is required when it listens on other addresses.
