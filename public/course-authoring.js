(() => {
  "use strict";

  const text = (value, fallback = "") => String(value ?? fallback).trim();
  const list = (value) => Array.isArray(value) ? value : [];
  const slug = (value, fallback) => text(value, fallback)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || fallback;

  function parseJson(value) {
    const source = text(value).replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    if (!source) throw new Error("Paste the JSON from the outside LLM first.");
    return JSON.parse(source);
  }

  function normalizeChoice(question, path) {
    const choices = list(question?.choices).map((choice) => text(choice)).filter(Boolean);
    const answer = Number(question?.answer);
    if (!text(question?.prompt) || choices.length < 2 || !Number.isInteger(answer) || answer < 0 || answer >= choices.length) {
      throw new Error(`${path} needs a prompt, at least two choices, and a zero-based numeric answer.`);
    }
    return {
      type: "multiple-choice",
      prompt: text(question.prompt),
      choices,
      answer,
      explanation: text(question.explanation, "Review the source material for this answer.")
    };
  }

  function normalizeCode(question, path) {
    const required = list(question?.required).map((item) => text(item).toLowerCase().replace(/\s+/g, "")).filter(Boolean);
    if (!text(question?.prompt) || !text(question?.solution) || required.length === 0) {
      throw new Error(`${path} needs prompt, solution, and at least one required code fragment.`);
    }
    return {
      type: "coding",
      prompt: text(question.prompt),
      context: text(question.context),
      starter: String(question.starter ?? ""),
      solution: String(question.solution),
      hint: text(question.hint),
      language: text(question.language, "text"),
      required
    };
  }

  function normalizeWritten(question, path) {
    if (!text(question?.prompt) || !text(question?.modelAnswer || question?.answer)) {
      throw new Error(`${path} needs a prompt and modelAnswer.`);
    }
    return {
      type: "short-answer",
      prompt: text(question.prompt),
      modelAnswer: text(question.modelAnswer || question.answer),
      explanation: text(question.explanation)
    };
  }

  function normalizeLesson(rawLesson, unit, lessonIndex) {
    const path = `Unit ${unit.number}, lesson ${lessonIndex + 1}`;
    const article = rawLesson?.article || {};
    const questions = rawLesson?.questions || {};
    const lessonId = slug(rawLesson?.id || rawLesson?.title, `imported-${unit.id}-${lessonIndex + 1}`);
    const sections = list(article.sections).map((section) => ({
      title: text(section?.title),
      paragraphs: list(section?.paragraphs).map((paragraph) => text(paragraph)).filter(Boolean),
      ...(list(section?.bullets).length ? { bullets: list(section.bullets).map((bullet) => text(bullet)).filter(Boolean) } : {}),
      ...(text(section?.code) ? { code: String(section.code) } : {})
    })).filter((section) => section.title && section.paragraphs.length);
    const mixedQuestions = list(rawLesson?.questions);
    const legacyQuestions = mixedQuestions.length ? mixedQuestions : [
      ...list(questions.multipleChoice).map((question) => ({ ...question, type: "multiple-choice" })),
      ...list(questions.shortAnswer).map((question) => ({ ...question, type: "short-answer" })),
      ...list(questions.coding).map((question) => ({ ...question, type: "coding" }))
    ];
    const concepts = [];
    const codes = [];
    const written = [];
    const all = [];
    legacyQuestions.forEach((question, index) => {
      const type = text(question?.type, "multiple-choice").toLowerCase();
      if (["multiple-choice", "multiple_choice", "true-false", "true_false"].includes(type)) {
        const candidate = type.startsWith("true") && !list(question?.choices).length
          ? { ...question, choices: ["True", "False"] }
          : question;
        const normalized = normalizeChoice(candidate, `${path}, question ${index + 1}`);
        normalized.type = type.startsWith("true") ? "true-false" : "multiple-choice";
        concepts.push(normalized);
        all.push(normalized);
      } else if (["short-answer", "short_answer", "written", "open-ended", "open_ended"].includes(type)) {
        const normalized = normalizeWritten(question, `${path}, question ${index + 1}`);
        written.push(normalized);
        all.push(normalized);
      } else if (type === "coding") {
        const normalized = normalizeCode(question, `${path}, question ${index + 1}`);
        codes.push(normalized);
        all.push(normalized);
      } else {
        throw new Error(`${path}, question ${index + 1} has unsupported type "${type}".`);
      }
    });

    if (!text(rawLesson?.title) || !text(rawLesson?.mentalModel) || sections.length === 0) {
      throw new Error(`${path} needs a title, mentalModel, and at least one complete article section.`);
    }
    if (concepts.length + codes.length + written.length === 0) throw new Error(`${path} needs at least one practice question.`);

    return {
      lesson: {
        id: lessonId,
        number: text(rawLesson.number, `${unit.number}.${lessonIndex + 1}`),
        title: text(rawLesson.title),
        shortTitle: text(rawLesson.shortTitle, rawLesson.title),
        minutes: Math.max(1, Number(rawLesson.minutes) || 30),
        summary: text(rawLesson.summary),
        plainEnglish: text(rawLesson.mentalModel),
        keyIdeas: list(rawLesson.keyIdeas).map((idea) => ({ title: text(idea?.title), body: text(idea?.body) })).filter((idea) => idea.title && idea.body),
        exampleTitle: text(rawLesson.workedExample?.title, "Worked example"),
        exampleCode: String(rawLesson.workedExample?.content ?? ""),
        exampleNotes: list(rawLesson.workedExample?.steps).map((step) => text(step)).filter(Boolean),
        mistake: text(rawLesson.commonMistake),
        unitId: unit.id,
        unitNumber: unit.number,
        unitTitle: unit.title,
        unitSourceNote: unit.sourceNote,
        imported: true
      },
      article: {
        objectives: list(article.objectives).map((item) => text(item)).filter(Boolean),
        sections,
        reasoningTitle: text(article.reusableMethod?.title, "A method you can reuse"),
        reasoningSteps: list(article.reusableMethod?.steps).map((step) => text(step)).filter(Boolean),
        checks: list(article.retrievalChecks).map((check) => ({ question: text(check?.question), answer: text(check?.answer) })).filter((check) => check.question && check.answer),
        mastery: list(article.mastery).map((item) => text(item)).filter(Boolean)
      },
      questions: { concepts, codes, written, all }
    };
  }

  function normalizeImport(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("The import must be one JSON object.");
    const units = list(raw.units);
    if (units.length === 0) throw new Error("The import needs a non-empty units array.");
    const normalized = [];
    units.forEach((rawUnit, unitIndex) => {
      const unit = {
        id: slug(rawUnit?.id || rawUnit?.title, `unit-${Date.now()}-${unitIndex + 1}`),
        number: text(rawUnit?.number, String(unitIndex + 1)),
        title: text(rawUnit?.title),
        sourceNote: text(rawUnit?.sourceNote, "Imported from supplied course materials.")
      };
      if (!unit.title) throw new Error(`Unit ${unitIndex + 1} needs a title.`);
      const lessons = list(rawUnit?.lessons);
      if (lessons.length === 0) throw new Error(`Unit ${unit.number} needs at least one lesson.`);
      normalized.push({ unit, lessons: lessons.map((lesson, index) => normalizeLesson(lesson, unit, index)) });
    });
    return normalized;
  }

  function existingUnits(lessons, fallbackUnit) {
    const units = [];
    const seen = new Set();
    lessons.forEach((lesson) => {
      const id = lesson.unitId || fallbackUnit.id;
      if (seen.has(id)) return;
      seen.add(id);
      units.push({
        id,
        number: lesson.unitNumber || fallbackUnit.number,
        title: lesson.unitTitle || fallbackUnit.title,
        sourceNote: lesson.unitSourceNote || fallbackUnit.sourceNote
      });
    });
    return units;
  }

  function organizationText(lessons, fallbackUnit) {
    const units = existingUnits(lessons, fallbackUnit);
    return units.map((unit) => {
      const unitLessons = lessons.filter((lesson) => (lesson.unitId || fallbackUnit.id) === unit.id);
      return `- Unit ${unit.number}: ${unit.title}\n${unitLessons.map((lesson) => `  - ${lesson.number}: ${lesson.title}`).join("\n")}`;
    }).join("\n");
  }

  function schema() {
    return {
      units: [{
        id: "short-kebab-case-id",
        number: "2",
        title: "Unit title",
        sourceNote: "Which supplied slides or files this unit uses",
        lessons: [{
          id: "short-kebab-case-id",
          number: "2.1",
          title: "Full lesson title",
          shortTitle: "Short sidebar title",
          minutes: 35,
          summary: "One-sentence lesson summary",
          mentalModel: "A concrete, plain-language model that makes the lesson intuitive",
          keyIdeas: [{ title: "Key idea", body: "Short explanation" }],
          commonMistake: "A realistic misconception and how to avoid it",
          workedExample: { title: "Worked example title", content: "Complete example or calculation", steps: ["Step and explanation"] },
          article: {
            objectives: ["Observable learning objective"],
            sections: [{ title: "Section title", paragraphs: ["Complete explanatory paragraph"], bullets: ["Optional supporting point"], code: "Optional code or calculation" }],
            reusableMethod: { title: "Method title", steps: ["Reusable step"] },
            retrievalChecks: [{ question: "Recall question", answer: "Complete answer" }],
            mastery: ["I can... statement"]
          },
          questions: [{
            type: "multiple-choice | true-false | short-answer | coding",
            prompt: "string",
            choices: ["Only for multiple-choice; omit otherwise"],
            answer: 0,
            modelAnswer: "Only for short-answer; omit otherwise",
            explanation: "Answer explanation",
            context: "Only for coding; omit otherwise",
            starter: "Only for coding; omit otherwise",
            solution: "Only for coding; omit otherwise",
            hint: "Only for coding; omit otherwise",
            language: "Only for coding; omit otherwise",
            required: ["Only for coding: lower-case whitespace-free solution fragment"]
          }]
        }]
      }]
    };
  }

  function buildPrompt(config, lessons) {
    const organization = organizationText(lessons, config.fallbackUnit);
    return [
      `You are creating or rebuilding my ${config.courseCode} ${config.courseName} study portal. I will provide course slides, PDFs, notes, or other class materials after this prompt.`,
      "",
      "Use those supplied materials as the source of truth. Do not invent course-specific facts. Read all supplied material, group related material into coherent units, and produce a complete standalone course that can recreate the portal from scratch. Write the complete teaching content—not an outline and not a summary of what you would write.",
      "",
      "Each lesson must match this learning format:",
      "1. A clear mental model in plain language.",
      "2. Specific learning objectives and three or more foundation ideas.",
      "3. A complete, easy-to-understand article with enough sections and paragraphs to cover every topic from the relevant slides.",
      "4. A fully worked example with explained steps.",
      "5. A common mistake, a reusable reasoning method, retrieval questions with answers, and mastery checks.",
      "6. Several practice questions per lesson. You decide which mix of multiple-choice, true/false, short-answer, and coding questions best teaches and tests the supplied material. Do not force a question type that does not fit the course.",
      "",
      "Preserve formulas, edge cases, terminology, examples, and distinctions from the materials. Organize by topic and learning sequence rather than blindly making one lesson per file. Avoid filler, motivational prose, and references to slide numbers unless needed for attribution.",
      "",
      organization ? "The portal currently has this organization. You may preserve, improve, reorganize, or replace it based on the supplied materials:" : "The portal is currently empty. Create its complete unit and lesson organization from the supplied materials.",
      organization,
      "",
      "Return only valid JSON—no markdown fences, introduction, commentary, or trailing commas. Use zero-based numeric answer indexes. Match this exact schema:",
      JSON.stringify(schema(), null, 2)
    ].join("\n");
  }

  function loadStored(config) {
    try {
      const raw = JSON.parse(localStorage.getItem(config.storageKey) || "[]");
      if (Array.isArray(raw)) return { mode: "append", groups: raw };
      return raw && Array.isArray(raw.groups) ? raw : { mode: "append", groups: [] };
    } catch {
      return { mode: "append", groups: [] };
    }
  }

  function applyStored(data, config) {
    const stored = loadStored(config);
    if (stored.mode === "replace" && stored.groups.length) {
      data.lessons.splice(0, data.lessons.length);
      for (const key of Object.keys(data.lessonArticles)) delete data.lessonArticles[key];
      for (const key of Object.keys(data.questionBank)) delete data.questionBank[key];
    }
    const known = new Set(data.lessons.map((lesson) => lesson.id));
    stored.groups.forEach((group) => {
      list(group?.lessons).forEach((entry) => {
        if (!entry?.lesson?.id || known.has(entry.lesson.id)) return;
        known.add(entry.lesson.id);
        data.lessons.push(entry.lesson);
        data.lessonArticles[entry.lesson.id] = entry.article;
        data.questionBank[entry.lesson.id] = entry.questions;
      });
    });
    return data;
  }

  function escapeHtml(value) {
    return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  }

  function copyText(value, button) {
    const done = () => {
      const previous = button.textContent;
      button.textContent = "Copied";
      window.setTimeout(() => { button.textContent = previous; }, 1400);
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(value).then(done).catch(() => fallbackCopy(value, done));
    } else fallbackCopy(value, done);
  }

  function fallbackCopy(value, done) {
    const area = document.createElement("textarea");
    area.value = value;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    document.execCommand("copy");
    area.remove();
    done();
  }

  function openDialog(config, data, onImported) {
    const prompt = buildPrompt(config, data.lessons);
    const dialog = document.createElement("dialog");
    dialog.className = "course-authoring-dialog";
    dialog.innerHTML = `
      <form method="dialog" class="course-authoring-head">
        <div><p>Add course material</p><h2>Add to ${escapeHtml(config.courseCode)}</h2></div>
        <button type="submit" aria-label="Close add content dialog">Close</button>
      </form>
      <div class="course-authoring-body">
        <section>
          <span class="authoring-step">1</span>
          <div><h3>Copy the prompt</h3><p>Give this prompt and your new slides or course files to an outside LLM.</p></div>
          <button type="button" data-copy-prompt>Copy prompt</button>
        </section>
        <textarea class="authoring-prompt" readonly aria-label="Prompt for outside LLM">${escapeHtml(prompt)}</textarea>
        <section>
          <span class="authoring-step">2</span>
          <div><h3>Import its JSON</h3><p>Paste the complete JSON response, then choose whether it replaces the course or adds to it. The result is saved on this device.</p></div>
        </section>
        <textarea class="authoring-import" data-import-json spellcheck="false" placeholder='Paste { "units": [...] } here' aria-label="JSON course content"></textarea>
        <fieldset class="authoring-import-mode"><legend>How should this import be applied?</legend><label><input type="radio" name="import-mode" value="replace" checked> Replace the entire course</label><label><input type="radio" name="import-mode" value="append"> Add to the current course</label></fieldset>
        <div class="authoring-actions"><p data-import-status role="status"></p><button type="button" data-import-submit>Import content</button></div>
      </div>`;
    document.body.append(dialog);
    dialog.querySelector("[data-copy-prompt]").addEventListener("click", (event) => copyText(prompt, event.currentTarget));
    dialog.querySelector("[data-import-submit]").addEventListener("click", () => {
      const status = dialog.querySelector("[data-import-status]");
      try {
        const normalized = normalizeImport(parseJson(dialog.querySelector("[data-import-json]").value));
        const mode = dialog.querySelector('input[name="import-mode"]:checked').value;
        const existingIds = new Set(data.lessons.map((lesson) => lesson.id));
        const duplicate = mode === "append" && normalized.flatMap((group) => group.lessons).find((entry) => existingIds.has(entry.lesson.id));
        if (duplicate) throw new Error(`Lesson id "${duplicate.lesson.id}" already exists. Use a new id or replace the entire course.`);
        const previous = loadStored(config);
        const groups = mode === "replace" ? normalized : [...previous.groups, ...normalized];
        localStorage.setItem(config.storageKey, JSON.stringify({ mode, groups }));
        if (mode === "replace") {
          data.lessons.splice(0, data.lessons.length);
          for (const key of Object.keys(data.lessonArticles)) delete data.lessonArticles[key];
          for (const key of Object.keys(data.questionBank)) delete data.questionBank[key];
        }
        normalized.forEach((group) => group.lessons.forEach((entry) => {
          data.lessons.push(entry.lesson);
          data.lessonArticles[entry.lesson.id] = entry.article;
          data.questionBank[entry.lesson.id] = entry.questions;
        }));
        status.className = "success";
        status.textContent = `Imported ${normalized.reduce((count, group) => count + group.lessons.length, 0)} lesson(s).`;
        dialog.close();
        onImported();
      } catch (error) {
        status.className = "error";
        status.textContent = error instanceof SyntaxError ? `Invalid JSON: ${error.message}` : error.message;
      }
    });
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    dialog.showModal();
  }

  window.LifepaneCourseAuthoring = {
    applyStored,
    buildPrompt,
    existingUnits,
    normalizeImport,
    openDialog,
    parseJson
  };
})();
