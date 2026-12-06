# Coursera Full Kit

Unified Manifest V3 Chrome Extension combining **Coursera Skip Tool** and **Coursera Assignment Solver** into a single modular extension for completing Coursera courses end-to-end.

## Features

- **1-Click Full Course Mode (`Full Course` tab)**
  - **Course Link Launcher:** Paste any `https://www.coursera.org/learn/<slug>` link (or run directly on an open course tab).
  - **Phase 1:** Completes all video lectures, supplement readings, and completable widgets/discussions in rate-limited batches.
  - **Phase 2:** Navigates through every quiz, graded/practice assignment, and ungraded lab, opens/resumes attempts, solves questions with Gemini AI, clicks **Mark as complete** buttons where available, accepts the Honor Code checkbox, and submits automatically. External cloud sandboxes (Jupyter/Vocareum), file uploads, or peer reviews are flagged with direct **Open** links.
  - **Phase 3:** Opens the course **Grades** page (`/home/assignments`) and provides quick **Open Grades** and **Get Certificate** (`/accomplishments`) links once eligible.
- **Single-Item & Media-Only Completion (`Full Course` tab)**
  - Mark the current video lecture or reading complete, or run **Videos & Readings Only** without touching quizzes.
- **AI Quiz & Assignment Solver (`Quiz AI` tab)**
  - Scrapes single-choice (`radio`), multiple-choice (`checkbox`), short text inputs, and Slate rich-text essays.
  - Solves detected questions via Google Gemini API (`gemini-3-flash-preview` default, configurable in Settings) and fills answers directly into the DOM.
  - Extracts all questions to copyable JSON without requiring an API key.
- **Course Syllabus & Quiz Navigator (`Syllabus` tab)**
  - Loads course structure from `onDemandCourseMaterials.v2`, displays counts for videos, readings, and quizzes/assignments, and provides one-click navigation links to each assessment.
- **Configurable AI Settings (`Settings` tab)**
  - Stores your Gemini API key and preferred model locally in `chrome.storage.local`, with a built-in **Test Key** check.

## Folder Structure

```text
COURSERA FULL KIT/
├── manifest.json
├── README.md
├── .gitignore
├── icons/
│   ├── icon16.png
│   ├── icon32.png
│   ├── icon48.png
│   └── icon128.png
└── src/
    ├── background/
    │   └── service-worker.js     # Gemini AI client & API key test handler
    ├── content/
    │   ├── intercept.js          # MAIN-world fetch/XHR passive capture
    │   ├── banner.js             # Floating in-page progress/status banner
    │   ├── coursera-api.js       # Coursera auth, syllabus, video/reading APIs
    │   ├── quiz-solver.js        # Question scraper & DOM answer applicator
    │   └── main.js               # Content script coordinator & message router
    └── popup/
        ├── popup.html            # Unified tabbed popup UI
        ├── popup.css             # Dark-theme popup styling
        └── popup.js              # Popup state, actions, syllabus & settings
```

## Installation (Chrome / Edge / Brave)

1. Open `chrome://extensions/` in your browser.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the `COURSERA FULL KIT` folder.
4. Open any enrolled course page under `https://www.coursera.org/learn/...` and click the **Coursera Full Kit** extension icon.

## Setup for AI Quiz Solving

1. Get a Gemini API key from [Google AI Studio](https://ai.google.dev/aistudio).
2. Open the extension popup → **Settings** tab.
3. Paste your API key, choose a model (default `gemini-3-flash-preview`), click **Save Settings**, and optionally click **Test Key**.

> **Disclaimer:** Created for educational and research purposes. Use responsibly in accordance with Coursera's Terms of Service and Honor Code.
