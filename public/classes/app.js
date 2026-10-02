(() => {
  "use strict";

  const authoring = window.LifepaneCourseAuthoring;
  const root = document.querySelector("#classes-app");
  const newDialog = document.querySelector("[data-new-class-dialog]");
  const registryKey = "lifepane.custom-courses.v1";
  let registry = loadRegistry();
  let activeId = localStorage.getItem("lifepane.custom-courses.active") || registry[0]?.id || null;
  let lessonIndex = 0;
  let mode = "teach";
  let questionIndex = 0;
  let selectedChoice = null;
  let checked = false;
  let writtenRevealed = false;
  let codeValue = "";
  let codeResult = "idle";

  const escapeHtml = (value) => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
  const slug = (value) => String(value || "class").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "class";

  function loadRegistry() {
    try {
      const value = JSON.parse(localStorage.getItem(registryKey) || "[]");
      return Array.isArray(value) ? value : [];
    } catch { return []; }
  }

  function saveRegistry() {
    localStorage.setItem(registryKey, JSON.stringify(registry));
    localStorage.setItem("lifepane.custom-courses.active", activeId || "");
  }

  function activeCourse() { return registry.find((course) => course.id === activeId) || registry[0] || null; }

  function configFor(course) {
    return {
      courseCode: course.code,
      courseName: course.name,
      storageKey: `lifepane.custom-course.${course.id}.imports`,
      fallbackUnit: { id: "unit-1", number: "1", title: "Course materials", sourceNote: "Supplied course materials" }
    };
  }

  function dataFor(course) {
    return authoring.applyStored({ lessons: [], lessonArticles: {}, questionBank: {} }, configFor(course));
  }

  function groupedQuestions(value) {
    if (Array.isArray(value)) return value.map((question) => ({ ...question, type: "multiple-choice" }));
    if (Array.isArray(value?.all)) return value.all;
    return [
      ...(value?.concepts || []).map((question) => ({ ...question, type: "multiple-choice" })),
      ...(value?.written || []),
      ...(value?.codes || [])
    ];
  }

  function classSwitcher() {
    return `<div class="class-switcher"><span>Class pages</span>${registry.map((course) => `<button type="button" data-course-id="${escapeHtml(course.id)}" class="${course.id === activeId ? "is-active" : ""}">${escapeHtml(course.code)} · ${escapeHtml(course.name)}</button>`).join("")}<button class="new-class-button" type="button" data-new-class>+ New class page</button></div>`;
  }

  function lessonNavigation(data, config) {
    return authoring.existingUnits(data.lessons, config.fallbackUnit).map((unit) => `<div class="unit-group-heading">Unit ${escapeHtml(unit.number)} · ${escapeHtml(unit.title)}</div>${data.lessons.map((lesson, index) => ({ lesson, index })).filter(({ lesson }) => (lesson.unitId || config.fallbackUnit.id) === unit.id).map(({ lesson, index }) => `<button type="button" data-lesson-index="${index}" class="${index === lessonIndex ? "is-active" : ""}"><span>${escapeHtml(lesson.number)}</span><strong>${escapeHtml(lesson.shortTitle)}</strong></button>`).join("")}`).join("");
  }

  function teachingMarkup(lesson, article) {
    return `<div class="teaching-layout"><article class="teaching-article"><section class="mental-model"><p class="section-label">The mental model</p><p>${escapeHtml(lesson.plainEnglish)}</p></section><section class="objectives"><p class="section-label">After this lesson, you should be able to</p><ul>${article.objectives.map((item) => `<li><span>✓</span>${escapeHtml(item)}</li>`).join("")}</ul></section><section class="foundation"><p class="section-label">Foundation</p><div class="foundation-list">${lesson.keyIdeas.map((idea, index) => `<div class="foundation-row"><span>${String(index + 1).padStart(2, "0")}</span><h3>${escapeHtml(idea.title)}</h3><p>${escapeHtml(idea.body)}</p></div>`).join("")}</div></section><div class="article-sections">${article.sections.map((section, index) => `<section class="article-section"><div class="section-heading"><span>${String(index + 1).padStart(2, "0")}</span><h2>${escapeHtml(section.title)}</h2></div>${section.paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join("")}${section.bullets ? `<ul class="lesson-bullets">${section.bullets.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>` : ""}${section.code ? `<pre><code>${escapeHtml(section.code)}</code></pre>` : ""}</section>`).join("")}</div><section class="worked-example"><p class="section-label">Worked example</p><h2>${escapeHtml(lesson.exampleTitle)}</h2><pre><code>${escapeHtml(lesson.exampleCode)}</code></pre><ol>${lesson.exampleNotes.map((note) => `<li>${escapeHtml(note)}</li>`).join("")}</ol></section><section class="reusable-method"><p class="section-label">A method you can reuse</p><h2>${escapeHtml(article.reasoningTitle)}</h2><ol>${article.reasoningSteps.map((step) => `<li>${escapeHtml(step)}</li>`).join("")}</ol></section><section class="retrieve"><p class="section-label">Stop and retrieve</p><h2>Answer before you reveal</h2><div class="retrieval-list">${article.checks.map((check, index) => `<details><summary><span>Q${index + 1}</span>${escapeHtml(check.question)}<b>+</b></summary><p>${escapeHtml(check.answer)}</p></details>`).join("")}</div></section><section class="mastery"><p class="section-label">Mastery check</p><h2>Move on when these feel true</h2><ul>${article.mastery.map((item) => `<li><span></span>${escapeHtml(item)}</li>`).join("")}</ul><button class="primary-button" type="button" data-open-learning>Practice this lesson</button></section></article><aside class="study-notes"><div class="mistake"><h3>Common mistake</h3><p>${escapeHtml(lesson.mistake)}</p></div></aside></div>`;
  }

  function learningMarkup(lesson, data) {
    const questions = groupedQuestions(data.questionBank[lesson.id]);
    const question = questions[questionIndex];
    if (!question) return `<div class="class-empty"><strong>No questions yet</strong></div>`;
    const type = question.type || "multiple-choice";
    let body = "";
    if (type === "multiple-choice" || type === "true-false") {
      body = `<div class="choice-list">${question.choices.map((choice, index) => `<button type="button" data-choice="${index}" class="${checked && index === question.answer ? "is-correct" : checked && index === selectedChoice ? "is-wrong" : selectedChoice === index ? "is-chosen" : ""}"><span>${String.fromCharCode(65 + index)}</span>${escapeHtml(choice)}</button>`).join("")}</div><button class="primary-button" type="button" data-check-choice ${selectedChoice === null ? "disabled" : ""}>Check answer</button>${checked ? `<div class="feedback ${selectedChoice === question.answer ? "success" : "error"}"><strong>${selectedChoice === question.answer ? "Correct" : "Review the answer"}</strong><p>${escapeHtml(question.explanation)}</p></div>` : ""}`;
    } else if (type === "short-answer") {
      body = `<textarea data-written-answer placeholder="Write your answer before revealing the model answer"></textarea><button class="primary-button" type="button" data-reveal-written>${writtenRevealed ? "Hide model answer" : "Reveal model answer"}</button>${writtenRevealed ? `<div class="feedback success"><strong>Model answer</strong><p>${escapeHtml(question.modelAnswer)}</p><p>${escapeHtml(question.explanation)}</p></div>` : ""}`;
    } else {
      body = `<div class="code-editor-panel"><div class="code-editor-head"><span>${escapeHtml(question.language || "Code")}</span><button type="button" data-reset-code>Reset</button></div><textarea data-code-editor spellcheck="false">${escapeHtml(codeValue || question.starter)}</textarea><div class="code-actions"><button class="primary-button" type="button" data-check-code>Check code</button><span class="${codeResult === "pass" ? "pass" : codeResult === "fail" ? "fail" : ""}">${codeResult === "pass" ? "Correct" : codeResult === "fail" ? "Not yet" : ""}</span></div>${codeResult === "pass" ? `<details class="solution"><summary>Show model solution</summary><pre><code>${escapeHtml(question.solution)}</code></pre></details>` : ""}</div>`;
    }
    return `<section class="learning-panel generic-learning"><div class="practice-toolbar"><strong>Practice</strong><span>${questionIndex + 1} / ${questions.length}</span></div><p class="generic-question-type">${escapeHtml(type.replaceAll("-", " "))}</p><h2>${escapeHtml(question.prompt)}</h2>${body}<div class="question-arrows"><button type="button" data-question-step="-1" ${questionIndex === 0 ? "disabled" : ""}>← Previous</button><button type="button" data-question-step="1" ${questionIndex === questions.length - 1 ? "disabled" : ""}>Next →</button></div></section>`;
  }

  function render() {
    const course = activeCourse();
    if (!course) {
      root.innerHTML = `<div class="classes-empty"><div><p class="section-label">Classes</p><h1>Create your first class page</h1><p>Make a reusable Study Studio page, copy the universal course prompt, give it and your materials to an outside LLM, then import the JSON.</p><button class="primary-button" type="button" data-new-class>+ New class page</button></div></div>`;
      bind(); return;
    }
    const config = configFor(course);
    const data = dataFor(course);
    if (!data.lessons.length) {
      root.innerHTML = `<header class="course-header"><div class="course-mark">+</div><div><strong>${escapeHtml(course.code)}</strong><span>${escapeHtml(course.name)}</span></div><button class="course-add-button" type="button" data-add-content>Build course</button><button class="course-danger-button" type="button" data-delete-course>Delete class</button></header><div class="study-shell"><aside class="lesson-sidebar">${classSwitcher()}</aside><main class="lesson-main"><section class="empty-course"><p class="section-label">New class page</p><h1>${escapeHtml(course.code)} · ${escapeHtml(course.name)}</h1><p>${escapeHtml(course.description || "This page is ready for its course materials.")}</p><p>Use the universal prompt to generate the complete course from your slides, then paste the JSON and replace this empty course.</p><button class="primary-button" type="button" data-add-content>Open prompt and JSON import</button></section></main></div>`;
      bind(data, config); return;
    }
    lessonIndex = Math.min(lessonIndex, data.lessons.length - 1);
    const lesson = data.lessons[lessonIndex];
    const unit = { number: lesson.unitNumber || "1", title: lesson.unitTitle || "Course materials", sourceNote: lesson.unitSourceNote || "Imported course materials" };
    root.innerHTML = `<header class="course-header"><div class="course-mark">${escapeHtml(course.code.slice(0, 2))}</div><div><strong>${escapeHtml(course.code)}</strong><span>${escapeHtml(course.name)}</span></div><button class="course-add-button" type="button" data-add-content>+ Add content</button><button class="course-danger-button" type="button" data-delete-course>Delete class</button></header><div class="study-shell"><aside class="lesson-sidebar">${classSwitcher()}<div class="unit-heading"><span>Unit ${escapeHtml(unit.number)}</span><h2>${escapeHtml(unit.title)}</h2></div><nav>${lessonNavigation(data, config)}</nav><div class="source-note"><strong>Source set</strong><p>${escapeHtml(unit.sourceNote)}</p></div></aside><main class="lesson-main"><div class="lesson-wrap"><header class="lesson-heading"><div><p>Lesson ${escapeHtml(lesson.number)} · ${lesson.minutes} min</p><h1>${escapeHtml(lesson.title)}</h1><span>${escapeHtml(lesson.summary)}</span></div><div class="mode-tabs"><button data-mode="teach" class="${mode === "teach" ? "is-active" : ""}">Teaching</button><button data-mode="learn" class="${mode === "learn" ? "is-active" : ""}">Learning</button></div></header>${mode === "teach" ? teachingMarkup(lesson, data.lessonArticles[lesson.id]) : learningMarkup(lesson, data)}<footer class="lesson-footer"><button data-lesson-step="-1" ${lessonIndex === 0 ? "disabled" : ""}>← Previous</button><span>${lessonIndex + 1} / ${data.lessons.length}</span><button data-lesson-step="1" ${lessonIndex === data.lessons.length - 1 ? "disabled" : ""}>Next →</button></footer></div></main></div>`;
    bind(data, config);
  }

  function chooseQuestion(next, data) {
    questionIndex = next; selectedChoice = null; checked = false; writtenRevealed = false; codeValue = ""; codeResult = "idle"; render();
  }

  function bind(data, config) {
    root.querySelectorAll("[data-new-class]").forEach((button) => button.addEventListener("click", () => newDialog.showModal()));
    root.querySelectorAll("[data-course-id]").forEach((button) => button.addEventListener("click", () => { activeId = button.dataset.courseId; lessonIndex = 0; mode = "teach"; saveRegistry(); render(); }));
    root.querySelectorAll("[data-add-content]").forEach((button) => button.addEventListener("click", () => authoring.openDialog(config, data, () => { lessonIndex = 0; mode = "teach"; render(); })));
    root.querySelector("[data-delete-course]")?.addEventListener("click", () => { if (!window.confirm("Delete this custom class page?")) return; const index = registry.findIndex((course) => course.id === activeId); registry.splice(index, 1); localStorage.removeItem(config.storageKey); activeId = registry[0]?.id || null; saveRegistry(); render(); });
    root.querySelectorAll("[data-lesson-index]").forEach((button) => button.addEventListener("click", () => { lessonIndex = Number(button.dataset.lessonIndex); questionIndex = 0; mode = "teach"; render(); }));
    root.querySelectorAll("[data-lesson-step]").forEach((button) => button.addEventListener("click", () => { lessonIndex += Number(button.dataset.lessonStep); questionIndex = 0; render(); }));
    root.querySelectorAll("[data-mode]").forEach((button) => button.addEventListener("click", () => { mode = button.dataset.mode; questionIndex = 0; render(); }));
    root.querySelector("[data-open-learning]")?.addEventListener("click", () => { mode = "learn"; render(); });
    root.querySelectorAll("[data-question-step]").forEach((button) => button.addEventListener("click", () => chooseQuestion(questionIndex + Number(button.dataset.questionStep), data)));
    root.querySelectorAll("[data-choice]").forEach((button) => button.addEventListener("click", () => { selectedChoice = Number(button.dataset.choice); checked = false; render(); }));
    root.querySelector("[data-check-choice]")?.addEventListener("click", () => { checked = true; render(); });
    root.querySelector("[data-reveal-written]")?.addEventListener("click", () => { writtenRevealed = !writtenRevealed; render(); });
    root.querySelector("[data-code-editor]")?.addEventListener("input", (event) => { codeValue = event.target.value; codeResult = "idle"; });
    root.querySelector("[data-reset-code]")?.addEventListener("click", () => { codeValue = ""; codeResult = "idle"; render(); });
    root.querySelector("[data-check-code]")?.addEventListener("click", () => { const lesson = data.lessons[lessonIndex]; const question = groupedQuestions(data.questionBank[lesson.id])[questionIndex]; const normalized = (codeValue || question.starter).toLowerCase().replace(/#.*$/gm, "").replace(/\s+/g, ""); codeResult = question.required.every((fragment) => normalized.includes(fragment)); codeResult = codeResult ? "pass" : "fail"; render(); });
  }

  document.querySelector("[data-close-new-class]").addEventListener("click", () => newDialog.close());
  document.querySelector("[data-new-class-form]").addEventListener("submit", (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const code = String(form.get("code") || "").trim();
    const name = String(form.get("name") || "").trim();
    const base = slug(`${code}-${name}`);
    let id = base;
    let suffix = 2;
    while (registry.some((course) => course.id === id)) id = `${base}-${suffix++}`;
    registry.push({ id, code, name, description: String(form.get("description") || "").trim() });
    activeId = id;
    saveRegistry();
    event.currentTarget.reset();
    newDialog.close();
    render();
  });

  render();
})();
