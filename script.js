(function () {
  "use strict";

  /* ==================== تنظیمات ثابت ==================== */
  const CONFIG = {
    ADMIN_USER: "Admin_salehin",
    ADMIN_PASS: "24683583",
    DRAFT_STORAGE_KEY: "karnamehyar_admin_draft_v3",
    RESULTS_URL: "./results.json",
    SHEETJS_CDN: "https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js",
    EPSILON: 1e-9
  };

  /* ==================== وضعیت برنامه (کاملاً جدا: منتشرشده در برابر پیش‌نویس) ==================== */
  const state = {
    // داده‌های منتشرشده از results.json (منحصراً برای پنل دانش‌آموز)
    published: {
      loaded: false,
      loadingPromise: null,
      error: null,
      updatedAt: null,
      exams: []
    },
    // داده‌های پیش‌نویس مدیریت در localStorage (بدون اثر روی پنل دانش‌آموز)
    draft: {
      exams: [],
      students: [] // فهرست مدیریت‌شده دانش‌آموزان کلاس: [{ id, name }]
    },
    ui: {
      activeTab: "student",
      adminLoggedIn: false,
      adminSubTab: "exams",
      selectedStudentExamFilter: "all",
      lastStudentCode: "",
      editingExamId: null,
      editingRosterId: null,
      pendingImport: null, // { kind: 'tabular'|'json', ... }
      expandedExamIds: new Set()
    }
  };

  /* ==================== ابزارهای کمکی و DOM امن ==================== */
  function byId(id) {
    return document.getElementById(id);
  }

  function clearEl(node) {
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function createEl(tag, options, children) {
    const node = document.createElement(tag);
    if (options) {
      if (options.className) node.className = options.className;
      if (options.text !== undefined && options.text !== null) {
        node.textContent = String(options.text);
      }
      if (options.attrs) {
        Object.keys(options.attrs).forEach(function (k) {
          if (options.attrs[k] !== undefined && options.attrs[k] !== null) {
            node.setAttribute(k, String(options.attrs[k]));
          }
        });
      }
      if (options.style) {
        Object.keys(options.style).forEach(function (k) {
          node.style[k] = options.style[k];
        });
      }
      if (options.on) {
        Object.keys(options.on).forEach(function (evt) {
          node.addEventListener(evt, options.on[evt]);
        });
      }
    }
    if (Array.isArray(children)) {
      children.forEach(function (ch) {
        if (ch === null || ch === undefined) return;
        if (typeof ch === "string" || typeof ch === "number") {
          node.appendChild(document.createTextNode(String(ch)));
        } else {
          node.appendChild(ch);
        }
      });
    }
    return node;
  }

  function toEnglishDigits(value) {
    return String(value === null || value === undefined ? "" : value)
      .replace(/[۰-۹]/g, function (d) { return String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)); })
      .replace(/[٠-٩]/g, function (d) { return String("٠١٢٣٤٥٦٧٨٩".indexOf(d)); });
  }

  function normalizeStudentId(id) {
    return toEnglishDigits(id).trim().toUpperCase();
  }

  function formatFaNumber(num) {
    return new Intl.NumberFormat("fa-IR").format(Number(num) || 0);
  }

  function formatPercent(num) {
    const safe = Number.isFinite(num) ? num : 0;
    return new Intl.NumberFormat("fa-IR", {
      minimumFractionDigits: 1,
      maximumFractionDigits: 2
    }).format(safe) + "٪";
  }

  function showNotice(message, type) {
    const box = byId("globalNotice");
    box.textContent = message;
    box.className = "notice " + (type || "info");
    box.classList.remove("hidden");
    window.clearTimeout(showNotice._timer);
    showNotice._timer = window.setTimeout(function () {
      box.classList.add("hidden");
    }, 6000);
  }

  function renderErrorList(container, errors) {
    clearEl(container);
    if (!errors || !errors.length) {
      container.classList.add("hidden");
      return;
    }
    container.classList.remove("hidden");
    if (errors.length === 1) {
      container.textContent = errors[0];
      return;
    }
    container.appendChild(createEl("strong", { text: "لطفاً خطاهای زیر را برطرف کنید:" }));
    const ul = createEl("ul");
    errors.forEach(function (err) {
      ul.appendChild(createEl("li", { text: err }));
    });
    container.appendChild(ul);
  }

  function parseNonNegativeInt(val) {
    const cleaned = toEnglishDigits(val).trim();
    if (cleaned === "") return null;
    if (!/^\d+$/.test(cleaned)) return null;
    const n = Number(cleaned);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }

  function parsePositiveInt(val) {
    const n = parseNonNegativeInt(val);
    return n !== null && n >= 1 ? n : null;
  }

  /* ==================== موتور محاسبه درصد و رتبه‌بندی ==================== */
  function calculateWithoutPenalty(correct, total) {
    if (!total || total <= 0) return 0;
    return (correct / total) * 100;
  }

  function calculateWithPenalty(correct, wrong, total) {
    if (!total || total <= 0) return 0;
    // فرمول دقیق: به‌ازای هر سه پاسخ غلط، یک پاسخ صحیح کسر می‌شود (معادل Math.max(0, correct - wrong/3) / total * 100 بدون خطای اعشاری)
    const numerator = Math.max(0, 3 * correct - wrong);
    return (numerator / (3 * total)) * 100;
  }

  function assignCompetitionRanks(items, getScore, setRank) {
    const sorted = items.slice().sort(function (a, b) {
      return getScore(b) - getScore(a);
    });
    let lastScore = null;
    let currentRank = 0;
    sorted.forEach(function (item, idx) {
      const score = getScore(item);
      if (lastScore === null || Math.abs(score - lastScore) > CONFIG.EPSILON) {
        currentRank = idx + 1;
        lastScore = score;
      }
      setRank(item, currentRank);
    });
    return sorted;
  }

  function computeExamResults(exam) {
    const mathTotal = Number(exam.mathTotal) || 0;
    const scienceTotal = Number(exam.scienceTotal) || 0;
    const rawStudents = Array.isArray(exam.students) ? exam.students : [];

    const computedStudents = rawStudents.map(function (st) {
      const mc = Number(st.math.correct) || 0;
      const mw = Number(st.math.wrong) || 0;
      const mb = Number(st.math.blank) || 0;

      const sc = Number(st.science.correct) || 0;
      const sw = Number(st.science.wrong) || 0;
      const sb = Number(st.science.blank) || 0;

      const mathWithPenalty = calculateWithPenalty(mc, mw, mathTotal);
      const mathWithoutPenalty = calculateWithoutPenalty(mc, mathTotal);
      const scienceWithPenalty = calculateWithPenalty(sc, sw, scienceTotal);
      const scienceWithoutPenalty = calculateWithoutPenalty(sc, scienceTotal);
      const overallWithPenalty = (mathWithPenalty + scienceWithPenalty) / 2;
      const overallWithoutPenalty = (mathWithoutPenalty + scienceWithoutPenalty) / 2;

      return {
        id: String(st.id).trim(),
        name: String(st.name).trim(),
        math: {
          correct: mc,
          wrong: mw,
          blank: mb,
          total: mathTotal,
          withPenalty: mathWithPenalty,
          withoutPenalty: mathWithoutPenalty,
          rank: 0
        },
        science: {
          correct: sc,
          wrong: sw,
          blank: sb,
          total: scienceTotal,
          withPenalty: scienceWithPenalty,
          withoutPenalty: scienceWithoutPenalty,
          rank: 0
        },
        overallWithPenalty: overallWithPenalty,
        overallWithoutPenalty: overallWithoutPenalty,
        overallRank: 0
      };
    });

    // رتبه‌بندی مستقل بر اساس درصد با نمره منفی (۱، ۱، ۳، ۴)
    assignCompetitionRanks(
      computedStudents,
      function (s) { return s.math.withPenalty; },
      function (s, r) { s.math.rank = r; }
    );
    assignCompetitionRanks(
      computedStudents,
      function (s) { return s.science.withPenalty; },
      function (s, r) { s.science.rank = r; }
    );
    assignCompetitionRanks(
      computedStudents,
      function (s) { return s.overallWithPenalty; },
      function (s, r) { s.overallRank = r; }
    );

    const count = computedStudents.length;
    const mathAvg = count
      ? computedStudents.reduce(function (sum, s) { return sum + s.math.withPenalty; }, 0) / count
      : 0;
    const scienceAvg = count
      ? computedStudents.reduce(function (sum, s) { return sum + s.science.withPenalty; }, 0) / count
      : 0;
    const overallAvg = count
      ? computedStudents.reduce(function (sum, s) { return sum + s.overallWithPenalty; }, 0) / count
      : 0;

    return {
      id: String(exam.id),
      name: String(exam.name).trim(),
      date: String(exam.date || "").trim(),
      mathTotal: mathTotal,
      scienceTotal: scienceTotal,
      participantCount: count,
      averages: {
        mathWithPenalty: mathAvg,
        scienceWithPenalty: scienceAvg,
        overallWithPenalty: overallAvg
      },
      students: computedStudents
    };
  }

  /* ==================== اعتبارسنجی ساختار آزمون و JSON ==================== */
  function validateStudentRecord(record, mathTotal, scienceTotal, rowLabel) {
    const errors = [];
    const name = String(record && record.name !== undefined ? record.name : "").trim();
    const id = toEnglishDigits(record && record.id !== undefined ? record.id : "").trim();

    if (!name) errors.push(rowLabel + ": نام دانش‌آموز خالی است.");
    if (!id) errors.push(rowLabel + ": کد دانش‌آموز خالی است.");

    const math = record && record.math ? record.math : {};
    const science = record && record.science ? record.science : {};

    const mc = parseNonNegativeInt(math.correct);
    const mw = parseNonNegativeInt(math.wrong);
    const mb = parseNonNegativeInt(math.blank);
    const sc = parseNonNegativeInt(science.correct);
    const sw = parseNonNegativeInt(science.wrong);
    const sb = parseNonNegativeInt(science.blank);

    if (mc === null || mw === null || mb === null) {
      errors.push(rowLabel + ": مقادیر درست، غلط یا نزده ریاضی باید عدد صحیح نامنفی باشد.");
    } else if (mc + mw + mb !== mathTotal) {
      errors.push(
        rowLabel + " (" + (name || id || "نامشخص") + "): مجموع پاسخ‌های ریاضی (" +
        (mc + mw + mb) + ") با تعداد کل سؤالات ریاضی (" + mathTotal + ") برابر نیست."
      );
    }

    if (sc === null || sw === null || sb === null) {
      errors.push(rowLabel + ": مقادیر درست، غلط یا نزده علوم باید عدد صحیح نامنفی باشد.");
    } else if (sc + sw + sb !== scienceTotal) {
      errors.push(
        rowLabel + " (" + (name || id || "نامشخص") + "): مجموع پاسخ‌های علوم (" +
        (sc + sw + sb) + ") با تعداد کل سؤالات علوم (" + scienceTotal + ") برابر نیست."
      );
    }

    if (errors.length) {
      return { valid: false, errors: errors };
    }

    return {
      valid: true,
      errors: [],
      student: {
        name: name,
        id: id,
        math: { correct: mc, wrong: mw, blank: mb },
        science: { correct: sc, wrong: sw, blank: sb }
      }
    };
  }

  function validateExamObject(rawExam, examIndex) {
    const errors = [];
    const prefix = "آزمون " + (examIndex + 1);

    if (!rawExam || typeof rawExam !== "object" || Array.isArray(rawExam)) {
      return { valid: false, errors: [prefix + ": ساختار آزمون نامعتبر است."] };
    }

    const name = String(rawExam.name || "").trim();
    const date = String(rawExam.date || "").trim();
    const mathTotal = parsePositiveInt(rawExam.mathTotal);
    const scienceTotal = parsePositiveInt(rawExam.scienceTotal);

    if (!name) errors.push(prefix + ": نام آزمون مشخص نشده است.");
    if (!date) errors.push(prefix + " (" + (name || "بدون نام") + "): تاریخ آزمون مشخص نشده است.");
    if (mathTotal === null) errors.push(prefix + " (" + (name || "بدون نام") + "): تعداد سؤالات ریاضی باید عدد صحیح مثبت باشد.");
    if (scienceTotal === null) errors.push(prefix + " (" + (name || "بدون نام") + "): تعداد سؤالات علوم باید عدد صحیح مثبت باشد.");

    if (!Array.isArray(rawExam.students) || rawExam.students.length === 0) {
      errors.push(prefix + " (" + (name || "بدون نام") + "): حداقل یک دانش‌آموز باید ثبت شده باشد.");
      return { valid: false, errors: errors };
    }

    const validStudents = [];
    const seenIds = new Set();

    if (mathTotal !== null && scienceTotal !== null) {
      rawExam.students.forEach(function (st, idx) {
        const res = validateStudentRecord(st, mathTotal, scienceTotal, prefix + " - ردیف " + (idx + 1));
        if (!res.valid) {
          res.errors.forEach(function (e) { errors.push(e); });
        } else {
          const normId = normalizeStudentId(res.student.id);
          if (seenIds.has(normId)) {
            errors.push(prefix + " - ردیف " + (idx + 1) + ": کد دانش‌آموز «" + res.student.id + "» در این آزمون تکراری است.");
          } else {
            seenIds.add(normId);
            validStudents.push(res.student);
          }
        }
      });
    }

    if (errors.length) {
      return { valid: false, errors: errors };
    }

    return {
      valid: true,
      errors: [],
      exam: {
        id: rawExam.id ? String(rawExam.id).trim() : ("exam_" + Date.now() + "_" + examIndex),
        name: name,
        date: date,
        mathTotal: mathTotal,
        scienceTotal: scienceTotal,
        students: validStudents
      }
    };
  }

  function validateDataset(rawData) {
    if (!rawData || typeof rawData !== "object" || Array.isArray(rawData)) {
      return { valid: false, errors: ["ساختار فایل JSON نامعتبر است؛ ریشه فایل باید یک شیء JSON باشد."] };
    }
    if (!Array.isArray(rawData.exams)) {
      return { valid: false, errors: ["فایل JSON باید دارای آرایه exams باشد."] };
    }

    const errors = [];
    const exams = [];
    const seenExamIds = new Set();

    rawData.exams.forEach(function (ex, idx) {
      const res = validateExamObject(ex, idx);
      if (!res.valid) {
        res.errors.forEach(function (e) { errors.push(e); });
      } else {
        let finalId = res.exam.id;
        if (seenExamIds.has(finalId)) {
          finalId = finalId + "_" + (idx + 1);
          res.exam.id = finalId;
        }
        seenExamIds.add(finalId);
        exams.push(res.exam);
      }
    });

    const roster = [];
    if (Array.isArray(rawData.students)) {
      const seenRoster = new Set();
      rawData.students.forEach(function (st) {
        if (!st || typeof st !== "object") return;
        const id = toEnglishDigits(st.id || "").trim();
        const name = String(st.name || "").trim();
        const norm = normalizeStudentId(id);
        if (id && name && !seenRoster.has(norm)) {
          seenRoster.add(norm);
          roster.push({ id: id, name: name });
        }
      });
    }

    if (errors.length) {
      return { valid: false, errors: errors };
    }

    return {
      valid: true,
      errors: [],
      updatedAt: rawData.updatedAt ? String(rawData.updatedAt) : null,
      exams: exams,
      students: roster
    };
  }

  /* ==================== بارگذاری results.json (فقط برای پنل دانش‌آموز) ==================== */
  function updatePublishedStatusUI(status, message) {
    const bar = byId("publishedStatusBar");
    bar.textContent = message;
    bar.className = "status-pill status-" + status;
  }

  async function loadPublishedResults() {
    updatePublishedStatusUI("loading", "در حال دریافت آخرین نتایج منتشرشده از results.json...");
    state.published.loadingPromise = (async function () {
      try {
        const url = CONFIG.RESULTS_URL + "?v=" + Date.now();
        const response = await fetch(url, { cache: "no-store" });
        if (!response.ok) {
          throw new Error("فایل results.json در دسترس نیست (کد وضعیت: " + response.status + ").");
        }
        let jsonData;
        try {
          jsonData = await response.json();
        } catch (parseErr) {
          throw new Error("قالب فایل results.json معتبر نیست و قابل خواندن نمی‌باشد.");
        }

        const validation = validateDataset(jsonData);
        if (!validation.valid) {
          throw new Error("اطلاعات فایل results.json دارای خطای ساختاری است: " + validation.errors[0]);
        }

        state.published.exams = validation.exams.map(computeExamResults);
        state.published.updatedAt = validation.updatedAt;
        state.published.loaded = true;
        state.published.error = null;

        const countText = formatFaNumber(state.published.exams.length) + " آزمون منتشرشده آماده مشاهده است.";
        updatePublishedStatusUI("ok", "آخرین نتایج دریافت شد — " + countText);
        return true;
      } catch (err) {
        state.published.loaded = false;
        state.published.error = err && err.message ? err.message : "خطا در دریافت فایل results.json";
        updatePublishedStatusUI(
          "error",
          "عدم دسترسی به فایل results.json: " + state.published.error
        );
        return false;
      }
    })();

    return state.published.loadingPromise;
  }

  /* ==================== ذخیره و بازیابی پیش‌نویس مدیریت (localStorage) ==================== */
  function syncRosterFromExams() {
    const map = new Map();
    state.draft.students.forEach(function (st) {
      map.set(normalizeStudentId(st.id), { id: st.id, name: st.name });
    });
    state.draft.exams.forEach(function (ex) {
      ex.students.forEach(function (st) {
        const key = normalizeStudentId(st.id);
        if (!map.has(key)) {
          map.set(key, { id: st.id, name: st.name });
        }
      });
    });
    state.draft.students = Array.from(map.values()).sort(function (a, b) {
      return a.id.localeCompare(b.id, "fa");
    });
  }

  function loadDraftFromStorage() {
    try {
      const raw = localStorage.getItem(CONFIG.DRAFT_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const validation = validateDataset(parsed);
      if (validation.valid) {
        state.draft.exams = validation.exams;
        state.draft.students = validation.students;
        syncRosterFromExams();
      }
    } catch (err) {
      // اگر پیش‌نویس خراب بود، با وضعیت خالی شروع می‌کنیم
      state.draft.exams = [];
      state.draft.students = [];
    }
  }

  function saveDraftToStorage() {
    syncRosterFromExams();
    const payload = {
      version: 1,
      updatedAt: new Date().toISOString(),
      students: state.draft.students,
      exams: state.draft.exams
    };
    localStorage.setItem(CONFIG.DRAFT_STORAGE_KEY, JSON.stringify(payload));
  }

  function buildExportableJsonObject() {
    const computedExams = state.draft.exams.map(computeExamResults);
    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      exams: computedExams.map(function (ex) {
        return {
          id: ex.id,
          name: ex.name,
          date: ex.date,
          mathTotal: ex.mathTotal,
          scienceTotal: ex.scienceTotal,
          averages: {
            mathWithPenalty: Number(ex.averages.mathWithPenalty.toFixed(2)),
            scienceWithPenalty: Number(ex.averages.scienceWithPenalty.toFixed(2)),
            overallWithPenalty: Number(ex.averages.overallWithPenalty.toFixed(2))
          },
          students: ex.students.map(function (st) {
            return {
              id: st.id,
              name: st.name,
              math: {
                correct: st.math.correct,
                wrong: st.math.wrong,
                blank: st.math.blank,
                withPenalty: Number(st.math.withPenalty.toFixed(2)),
                withoutPenalty: Number(st.math.withoutPenalty.toFixed(2)),
                rank: st.math.rank
              },
              science: {
                correct: st.science.correct,
                wrong: st.science.wrong,
                blank: st.science.blank,
                withPenalty: Number(st.science.withPenalty.toFixed(2)),
                withoutPenalty: Number(st.science.withoutPenalty.toFixed(2)),
                rank: st.science.rank
              },
              overallWithPenalty: Number(st.overallWithPenalty.toFixed(2)),
              overallRank: st.overallRank
            };
          })
        };
      })
    };
  }

  /* ==================== پنل دانش‌آموز: جستجو و رندر کارنامه ==================== */
  async function handleStudentSearch(event) {
    if (event) event.preventDefault();
    const input = byId("studentCodeInput");
    const rawCode = input.value;
    const normalizedCode = normalizeStudentId(rawCode);
    const container = byId("studentReportContainer");

    clearEl(container);
    container.classList.remove("hidden");

    if (!normalizedCode) {
      container.appendChild(createEl("div", {
        className: "card alert alert-warning",
        text: "لطفاً کد اختصاصی دانش‌آموز را وارد کنید."
      }));
      return;
    }

    if (state.published.loadingPromise) {
      await state.published.loadingPromise;
    }

    if (!state.published.loaded) {
      const ok = await loadPublishedResults();
      if (!ok) {
        container.appendChild(createEl("div", {
          className: "card alert alert-error",
          text: "امکان دریافت فایل results.json وجود ندارد. لطفاً اتصال اینترنت را بررسی کنید یا به ادمین اطلاع دهید."
        }));
        return;
      }
    }

    state.ui.lastStudentCode = rawCode;
    state.ui.selectedStudentExamFilter = "all";
    renderStudentReport(normalizedCode);
  }

  function renderStudentReport(normalizedCode) {
    const container = byId("studentReportContainer");
    clearEl(container);
    container.classList.remove("hidden");

    // جستجوی دقیق کد دانش‌آموز فقط در داده‌های منتشرشده
    const entries = [];
    state.published.exams.forEach(function (exam) {
      const match = exam.students.find(function (st) {
        return normalizeStudentId(st.id) === normalizedCode;
      });
      if (match) {
        entries.push({ exam: exam, student: match });
      }
    });

    if (!entries.length) {
      container.appendChild(createEl("div", { className: "card empty-state" }, [
        createEl("h3", { text: "کارنامه‌ای یافت نشد" }),
        createEl("p", { text: "برای کد واردشده در نتایج منتشرشده هیچ آزمونی ثبت نشده است. صحت کد را بررسی کنید." })
      ]));
      return;
    }

    const latestStudent = entries[0].student;
    const totalExams = entries.length;
    const avgOverall = entries.reduce(function (s, item) {
      return s + item.student.overallWithPenalty;
    }, 0) / totalExams;
    const bestRank = Math.min.apply(null, entries.map(function (item) {
      return item.student.overallRank;
    }));

    // ۱. کارت خلاصه دانش‌آموز
    const summaryCard = createEl("div", { className: "card student-summary-card" }, [
      createEl("div", { className: "student-header-row" }, [
        createEl("div", null, [
          createEl("h2", { className: "student-name", text: latestStudent.name }),
          createEl("span", { className: "student-code-badge", text: "کد دانش‌آموز: " + latestStudent.id })
        ]),
        createEl("button", {
          className: "btn btn-secondary btn-sm print-hide",
          text: "چاپ کارنامه",
          attrs: { type: "button" },
          on: { click: function () { window.print(); } }
        })
      ]),
      createEl("div", { className: "kpi-row" }, [
        createEl("div", { className: "kpi-box" }, [
          createEl("span", { className: "kpi-label", text: "تعداد آزمون‌ها" }),
          createEl("span", { className: "kpi-value", text: formatFaNumber(totalExams) })
        ]),
        createEl("div", { className: "kpi-box" }, [
          createEl("span", { className: "kpi-label", text: "میانگین کلی (با نمره منفی)" }),
          createEl("span", { className: "kpi-value", text: formatPercent(avgOverall) })
        ]),
        createEl("div", { className: "kpi-box" }, [
          createEl("span", { className: "kpi-label", text: "بهترین رتبه کلی" }),
          createEl("span", { className: "kpi-value", text: "رتبه " + formatFaNumber(bestRank) })
        ])
      ])
    ]);
    container.appendChild(summaryCard);

    // ۲. نمودار بصری درصدها در آزمون‌ها
    const chartList = createEl("div", { className: "chart-list" });
    entries.forEach(function (item) {
      const st = item.student;
      const ex = item.exam;
      chartList.appendChild(createEl("div", { className: "chart-exam-row" }, [
        createEl("div", { className: "chart-exam-head" }, [
          createEl("span", { text: ex.name }),
          createEl("span", { className: "muted small-text", text: ex.date })
        ]),
        createEl("div", { className: "bar-group" }, [
          buildChartBarLine("ریاضی", st.math.withPenalty, "bar-math"),
          buildChartBarLine("علوم", st.science.withPenalty, "bar-science"),
          buildChartBarLine("میانگین", st.overallWithPenalty, "bar-overall")
        ])
      ]));
    });

    const chartCard = createEl("div", { className: "card" }, [
      createEl("div", { className: "section-head" }, [
        createEl("h3", { text: "نمای بصری درصدها (با نمره منفی)" }),
        createEl("div", { className: "chart-legend" }, [
          createEl("span", { className: "legend-item" }, [
            createEl("span", { className: "legend-dot dot-math" }),
            "ریاضی"
          ]),
          createEl("span", { className: "legend-item" }, [
            createEl("span", { className: "legend-dot dot-science" }),
            "علوم"
          ]),
          createEl("span", { className: "legend-item" }, [
            createEl("span", { className: "legend-dot dot-overall" }),
            "میانگین کل"
          ])
        ])
      ]),
      chartList
    ]);
    container.appendChild(chartCard);

    // ۳. فیلتر انتخاب آزمون (برای سوابق آزمون‌ها)
    if (entries.length > 1) {
      const filterWrap = createEl("div", { className: "filter-pills" });
      filterWrap.appendChild(createEl("button", {
        className: "pill-btn" + (state.ui.selectedStudentExamFilter === "all" ? " active" : ""),
        text: "همه آزمون‌ها (" + formatFaNumber(entries.length) + ")",
        attrs: { type: "button" },
        on: {
          click: function () {
            state.ui.selectedStudentExamFilter = "all";
            renderStudentReport(normalizedCode);
          }
        }
      }));

      entries.forEach(function (item) {
        filterWrap.appendChild(createEl("button", {
          className: "pill-btn" + (state.ui.selectedStudentExamFilter === item.exam.id ? " active" : ""),
          text: item.exam.name,
          attrs: { type: "button" },
          on: {
            click: function () {
              state.ui.selectedStudentExamFilter = item.exam.id;
              renderStudentReport(normalizedCode);
            }
          }
        }));
      });
      container.appendChild(filterWrap);
    }

    // ۴. کارت‌های تفصیلی هر آزمون
    const filteredEntries = state.ui.selectedStudentExamFilter === "all"
      ? entries
      : entries.filter(function (item) { return item.exam.id === state.ui.selectedStudentExamFilter; });

    filteredEntries.forEach(function (item) {
      container.appendChild(buildStudentExamCard(item.exam, item.student));
    });
  }

  function buildChartBarLine(label, value, colorClass) {
    const clamped = Math.max(0, Math.min(100, Number(value) || 0));
    return createEl("div", { className: "bar-line" }, [
      createEl("span", { text: label }),
      createEl("div", { className: "bar-track" }, [
        createEl("div", {
          className: "bar-fill " + colorClass,
          style: { width: clamped.toFixed(2) + "%" }
        })
      ]),
      createEl("span", { className: "bar-val", text: formatPercent(clamped) })
    ]);
  }

  function buildPercentCell(value, barClass) {
    const clamped = Math.max(0, Math.min(100, Number(value) || 0));
    return createEl("td", { className: "pct-cell" }, [
      createEl("strong", { text: formatPercent(clamped) }),
      createEl("div", { className: "mini-bar" }, [
        createEl("div", {
          className: "mini-bar-fill " + barClass,
          style: { width: clamped.toFixed(2) + "%" }
        })
      ])
    ]);
  }

  function buildStudentExamCard(exam, student) {
    const totalParticipants = exam.participantCount;

    const table = createEl("table", { className: "data-table" }, [
      createEl("thead", null, [
        createEl("tr", null, [
          createEl("th", { text: "درس" }),
          createEl("th", { text: "تعداد سؤال" }),
          createEl("th", { text: "صحیح" }),
          createEl("th", { text: "غلط" }),
          createEl("th", { text: "نزده" }),
          createEl("th", { text: "درصد با نمره منفی" }),
          createEl("th", { text: "درصد بدون نمره منفی" }),
          createEl("th", { text: "رتبه در درس" })
        ])
      ]),
      createEl("tbody", null, [
        createEl("tr", null, [
          createEl("td", null, [createEl("strong", { text: "ریاضی" })]),
          createEl("td", { text: formatFaNumber(student.math.total) }),
          createEl("td", { text: formatFaNumber(student.math.correct) }),
          createEl("td", { text: formatFaNumber(student.math.wrong) }),
          createEl("td", { text: formatFaNumber(student.math.blank) }),
          buildPercentCell(student.math.withPenalty, "bar-math"),
          buildPercentCell(student.math.withoutPenalty, "bar-neutral"),
          createEl("td", null, [
            createEl("span", { className: "rank-badge", text: formatFaNumber(student.math.rank) })
          ])
        ]),
        createEl("tr", null, [
          createEl("td", null, [createEl("strong", { text: "علوم" })]),
          createEl("td", { text: formatFaNumber(student.science.total) }),
          createEl("td", { text: formatFaNumber(student.science.correct) }),
          createEl("td", { text: formatFaNumber(student.science.wrong) }),
          createEl("td", { text: formatFaNumber(student.science.blank) }),
          buildPercentCell(student.science.withPenalty, "bar-science"),
          buildPercentCell(student.science.withoutPenalty, "bar-neutral"),
          createEl("td", null, [
            createEl("span", { className: "rank-badge", text: formatFaNumber(student.science.rank) })
          ])
        ])
      ])
    ]);

    return createEl("div", { className: "card exam-report-card" }, [
      createEl("div", { className: "exam-meta" }, [
        createEl("h3", { text: exam.name }),
        createEl("span", { className: "exam-date-badge", text: "تاریخ آزمون: " + exam.date })
      ]),
      createEl("div", { className: "ranks-strip" }, [
        createEl("div", { className: "rank-tile math" }, [
          createEl("span", { className: "rank-tile-label", text: "رتبه درس ریاضی" }),
          createEl("span", {
            className: "rank-tile-value",
            text: formatFaNumber(student.math.rank) + " از " + formatFaNumber(totalParticipants)
          })
        ]),
        createEl("div", { className: "rank-tile science" }, [
          createEl("span", { className: "rank-tile-label", text: "رتبه درس علوم" }),
          createEl("span", {
            className: "rank-tile-value",
            text: formatFaNumber(student.science.rank) + " از " + formatFaNumber(totalParticipants)
          })
        ]),
        createEl("div", { className: "rank-tile overall" }, [
          createEl("span", { className: "rank-tile-label", text: "رتبه کلی در آزمون" }),
          createEl("span", {
            className: "rank-tile-value",
            text: formatFaNumber(student.overallRank) + " از " + formatFaNumber(totalParticipants)
          })
        ])
      ]),
      createEl("div", { className: "table-wrap" }, [table]),
      createEl("div", { className: "overall-footer-bar" }, [
        createEl("span", null, [
          "میانگین دو درس با نمره منفی (مبنای رتبه کلی): ",
          createEl("strong", { text: formatPercent(student.overallWithPenalty) })
        ]),
        createEl("span", null, [
          "میانگین بدون نمره منفی: ",
          createEl("strong", { text: formatPercent(student.overallWithoutPenalty) })
        ])
      ])
    ]);
  }

  /* ==================== پنل ادمین: احراز هویت و ناوبری ==================== */
  function switchMainTab(tab) {
    state.ui.activeTab = tab;
    const isStudent = tab === "student";
    byId("studentSection").classList.toggle("hidden", !isStudent);
    byId("adminSection").classList.toggle("hidden", isStudent);
    byId("studentTabBtn").classList.toggle("active", isStudent);
    byId("adminTabBtn").classList.toggle("active", !isStudent);
    byId("studentTabBtn").setAttribute("aria-pressed", String(isStudent));
    byId("adminTabBtn").setAttribute("aria-pressed", String(!isStudent));
  }

  function switchAdminSubTab(subTab) {
    state.ui.adminSubTab = subTab;
    byId("adminSubExams").classList.toggle("hidden", subTab !== "exams");
    byId("adminSubImport").classList.toggle("hidden", subTab !== "import");
    byId("adminSubStudents").classList.toggle("hidden", subTab !== "students");

    byId("subTabExamsBtn").classList.toggle("active", subTab === "exams");
    byId("subTabImportBtn").classList.toggle("active", subTab === "import");
    byId("subTabStudentsBtn").classList.toggle("active", subTab === "students");
  }

  function handleAdminLogin(event) {
    event.preventDefault();
    const user = byId("adminUsername").value.trim();
    const pass = byId("adminPassword").value;
    const errBox = byId("loginErrorBox");

    if (user === CONFIG.ADMIN_USER && pass === CONFIG.ADMIN_PASS) {
      state.ui.adminLoggedIn = true;
      errBox.classList.add("hidden");
      byId("adminLoginCard").classList.add("hidden");
      byId("adminDashboard").classList.remove("hidden");
      byId("adminPassword").value = "";
      renderAdminAll();
      if (!byId("examRowsBody").children.length) {
        addExamScoreRow();
      }
      showNotice("با موفقیت وارد پنل ادمین شدید.", "success");
    } else {
      errBox.textContent = "نام کاربری یا رمز عبور اشتباه است.";
      errBox.classList.remove("hidden");
    }
  }

  function handleAdminLogout() {
    state.ui.adminLoggedIn = false;
    byId("adminDashboard").classList.add("hidden");
    byId("adminLoginCard").classList.remove("hidden");
    resetExamForm();
    cancelRosterEdit();
    showNotice("از پنل ادمین خارج شدید.", "info");
  }

  /* ==================== آمار کلاس و رندر داشبورد مدیریت ==================== */
  function renderAdminAll() {
    renderAdminStats();
    renderAdminExamsList();
    renderRosterTable();
  }

  function renderAdminStats() {
    const container = byId("adminStatsGrid");
    clearEl(container);

    const computedExams = state.draft.exams.map(computeExamResults);
    const examCount = computedExams.length;

    const uniqueStudents = new Set();
    state.draft.students.forEach(function (st) {
      uniqueStudents.add(normalizeStudentId(st.id));
    });
    let totalRecords = 0;
    let sumMath = 0;
    let sumScience = 0;
    let sumOverall = 0;

    computedExams.forEach(function (ex) {
      ex.students.forEach(function (st) {
        uniqueStudents.add(normalizeStudentId(st.id));
        totalRecords += 1;
        sumMath += st.math.withPenalty;
        sumScience += st.science.withPenalty;
        sumOverall += st.overallWithPenalty;
      });
    });

    const mathAvg = totalRecords ? sumMath / totalRecords : 0;
    const scienceAvg = totalRecords ? sumScience / totalRecords : 0;
    const overallAvg = totalRecords ? sumOverall / totalRecords : 0;

    const cards = [
      { label: "تعداد دانش‌آموزان", value: formatFaNumber(uniqueStudents.size), bar: null },
      { label: "تعداد آزمون‌ها", value: formatFaNumber(examCount), bar: null },
      { label: "میانگین ریاضی کلاس", value: formatPercent(mathAvg), bar: { pct: mathAvg, cls: "bar-math" } },
      { label: "میانگین علوم کلاس", value: formatPercent(scienceAvg), bar: { pct: scienceAvg, cls: "bar-science" } },
      { label: "میانگین کلی کلاس", value: formatPercent(overallAvg), bar: { pct: overallAvg, cls: "bar-overall" } }
    ];

    cards.forEach(function (c) {
      const cardEl = createEl("div", { className: "stat-card" }, [
        createEl("div", { className: "stat-card-label", text: c.label }),
        createEl("div", { className: "stat-card-value", text: c.value })
      ]);
      if (c.bar) {
        const clamped = Math.max(0, Math.min(100, c.bar.pct));
        cardEl.appendChild(createEl("div", { className: "mini-bar" }, [
          createEl("div", {
            className: "mini-bar-fill " + c.bar.cls,
            style: { width: clamped.toFixed(2) + "%" }
          })
        ]));
      }
      container.appendChild(cardEl);
    });
  }

  /* ==================== ویرایشگر جدول آزمون (ایجاد و ویرایش) ==================== */
  function addExamScoreRow(data) {
    const tbody = byId("examRowsBody");
    const rowData = data || {
      name: "",
      id: "",
      math: { correct: "", wrong: "", blank: "" },
      science: { correct: "", wrong: "", blank: "" }
    };

    const tr = createEl("tr");

    function makeInput(fieldName, type, value, extraAttrs) {
      const attrs = Object.assign({ type: type, "data-field": fieldName }, extraAttrs || {});
      const input = createEl("input", {
        attrs: attrs,
        on: { input: function () { updateRowValidationBadge(tr); } }
      });
      input.value = value !== undefined && value !== null ? String(value) : "";
      return input;
    }

    const statusBadge = createEl("span", { className: "row-status", text: "—" });

    const cells = [
      makeInput("name", "text", rowData.name, { placeholder: "نام دانش‌آموز" }),
      makeInput("id", "text", rowData.id, { placeholder: "A101", dir: "ltr" }),
      makeInput("mc", "number", rowData.math.correct, { min: "0", step: "1" }),
      makeInput("mw", "number", rowData.math.wrong, { min: "0", step: "1" }),
      makeInput("mb", "number", rowData.math.blank, { min: "0", step: "1" }),
      makeInput("sc", "number", rowData.science.correct, { min: "0", step: "1" }),
      makeInput("sw", "number", rowData.science.wrong, { min: "0", step: "1" }),
      makeInput("sb", "number", rowData.science.blank, { min: "0", step: "1" })
    ];

    cells.forEach(function (inp) {
      tr.appendChild(createEl("td", null, [inp]));
    });

    tr.appendChild(createEl("td", null, [statusBadge]));
    tr.appendChild(createEl("td", null, [
      createEl("button", {
        className: "btn btn-danger btn-sm",
        text: "×",
        attrs: { type: "button", title: "حذف ردیف" },
        on: {
          click: function () {
            tr.remove();
            if (!tbody.children.length) addExamScoreRow();
          }
        }
      })
    ]));

    tbody.appendChild(tr);
    updateRowValidationBadge(tr);
  }

  function readExamRow(tr) {
    function getVal(field) {
      const inp = tr.querySelector('[data-field="' + field + '"]');
      return inp ? inp.value : "";
    }
    return {
      name: getVal("name"),
      id: getVal("id"),
      math: { correct: getVal("mc"), wrong: getVal("mw"), blank: getVal("mb") },
      science: { correct: getVal("sc"), wrong: getVal("sw"), blank: getVal("sb") }
    };
  }

  function isRowCompletelyEmpty(record) {
    return (
      !record.name.trim() &&
      !record.id.trim() &&
      record.math.correct === "" &&
      record.math.wrong === "" &&
      record.math.blank === "" &&
      record.science.correct === "" &&
      record.science.wrong === "" &&
      record.science.blank === ""
    );
  }

  function updateRowValidationBadge(tr) {
    const badge = tr.querySelector(".row-status");
    if (!badge) return;
    const mathTotal = parsePositiveInt(byId("mathTotalInput").value);
    const scienceTotal = parsePositiveInt(byId("scienceTotalInput").value);
    const rec = readExamRow(tr);

    if (isRowCompletelyEmpty(rec)) {
      badge.className = "row-status";
      badge.textContent = "خالی";
      return;
    }

    if (mathTotal === null || scienceTotal === null) {
      badge.className = "row-status bad";
      badge.textContent = "تعداد سؤال نامعتبر";
      return;
    }

    const res = validateStudentRecord(rec, mathTotal, scienceTotal, "ردیف");
    if (res.valid) {
      badge.className = "row-status ok";
      badge.textContent = "معتبر";
    } else {
      badge.className = "row-status bad";
      badge.textContent = "ناسازگار";
    }
  }

  function refreshAllRowBadges() {
    const rows = byId("examRowsBody").querySelectorAll("tr");
    rows.forEach(updateRowValidationBadge);
  }

  function fillExamTableFromRoster() {
    if (!state.draft.students.length) {
      showNotice("فهرست دانش‌آموزان خالی است؛ ابتدا در بخش «فهرست دانش‌آموزان» دانش‌آموز اضافه کنید.", "warning");
      return;
    }
    const tbody = byId("examRowsBody");
    const existingIds = new Set();

    // حذف ردیف‌های کاملاً خالی پیش از اضافه کردن
    Array.from(tbody.querySelectorAll("tr")).forEach(function (tr) {
      const rec = readExamRow(tr);
      if (isRowCompletelyEmpty(rec)) {
        tr.remove();
      } else if (rec.id.trim()) {
        existingIds.add(normalizeStudentId(rec.id));
      }
    });

    let added = 0;
    state.draft.students.forEach(function (st) {
      if (!existingIds.has(normalizeStudentId(st.id))) {
        addExamScoreRow({
          name: st.name,
          id: st.id,
          math: { correct: "", wrong: "", blank: "" },
          science: { correct: "", wrong: "", blank: "" }
        });
        added += 1;
      }
    });

    if (added > 0) {
      showNotice(formatFaNumber(added) + " دانش‌آموز از فهرست کلاس به جدول اضافه شد.", "success");
    } else {
      showNotice("همه دانش‌آموزان فهرست کلاس از قبل در جدول این آزمون حضور دارند.", "info");
    }
  }

  function resetExamForm() {
    state.ui.editingExamId = null;
    byId("examFormTitle").textContent = "ایجاد آزمون جدید";
    byId("saveExamBtn").textContent = "ذخیره آزمون جدید";
    byId("cancelEditExamBtn").classList.add("hidden");
    byId("examNameInput").value = "";
    byId("examDateInput").value = "";
    byId("mathTotalInput").value = "20";
    byId("scienceTotalInput").value = "20";
    byId("bulkCsvInput").value = "";
    byId("bulkPasteBox").classList.add("hidden");
    renderErrorList(byId("examFormErrors"), []);

    const tbody = byId("examRowsBody");
    clearEl(tbody);
    addExamScoreRow();
  }

  function handleSaveExam(event) {
    event.preventDefault();
    const errBox = byId("examFormErrors");
    const name = byId("examNameInput").value.trim();
    const date = byId("examDateInput").value.trim();
    const mathTotal = parsePositiveInt(byId("mathTotalInput").value);
    const scienceTotal = parsePositiveInt(byId("scienceTotalInput").value);

    const errors = [];
    if (!name) errors.push("نام آزمون را وارد کنید.");
    if (!date) errors.push("تاریخ آزمون را وارد کنید.");
    if (mathTotal === null) errors.push("تعداد سؤالات ریاضی باید یک عدد صحیح مثبت باشد.");
    if (scienceTotal === null) errors.push("تعداد سؤالات علوم باید یک عدد صحیح مثبت باشد.");

    const rows = Array.from(byId("examRowsBody").querySelectorAll("tr"));
    const students = [];
    const seenIds = new Set();

    rows.forEach(function (tr, idx) {
      const rec = readExamRow(tr);
      if (isRowCompletelyEmpty(rec)) return;
      if (mathTotal !== null && scienceTotal !== null) {
        const res = validateStudentRecord(rec, mathTotal, scienceTotal, "ردیف " + (idx + 1));
        if (!res.valid) {
          res.errors.forEach(function (e) { errors.push(e); });
        } else {
          const normId = normalizeStudentId(res.student.id);
          if (seenIds.has(normId)) {
            errors.push("ردیف " + (idx + 1) + ": کد دانش‌آموز «" + res.student.id + "» تکراری است.");
          } else {
            seenIds.add(normId);
            students.push(res.student);
          }
        }
      }
    });

    if (!errors.length && !students.length) {
      errors.push("حداقل یک دانش‌آموز با اطلاعات معتبر وارد کنید.");
    }

    if (errors.length) {
      renderErrorList(errBox, errors);
      return;
    }

    renderErrorList(errBox, []);

    const examObj = {
      id: state.ui.editingExamId || ("exam_" + Date.now()),
      name: name,
      date: date,
      mathTotal: mathTotal,
      scienceTotal: scienceTotal,
      students: students
    };

    if (state.ui.editingExamId) {
      const idx = state.draft.exams.findIndex(function (e) { return e.id === state.ui.editingExamId; });
      if (idx >= 0) {
        state.draft.exams[idx] = examObj;
      } else {
        state.draft.exams.unshift(examObj);
      }
      showNotice("ویرایش آزمون «" + name + "» در پیش‌نویس ذخیره شد.", "success");
    } else {
      state.draft.exams.unshift(examObj);
      showNotice("آزمون «" + name + "» در پیش‌نویس ذخیره شد. برای انتشار، خروجی results.json بگیرید.", "success");
    }

    saveDraftToStorage();
    resetExamForm();
    renderAdminAll();
  }

  function startEditExam(examId) {
    const exam = state.draft.exams.find(function (e) { return e.id === examId; });
    if (!exam) return;

    state.ui.editingExamId = exam.id;
    byId("examFormTitle").textContent = "ویرایش آزمون: " + exam.name;
    byId("saveExamBtn").textContent = "ثبت تغییرات آزمون";
    byId("cancelEditExamBtn").classList.remove("hidden");

    byId("examNameInput").value = exam.name;
    byId("examDateInput").value = exam.date;
    byId("mathTotalInput").value = String(exam.mathTotal);
    byId("scienceTotalInput").value = String(exam.scienceTotal);
    renderErrorList(byId("examFormErrors"), []);

    const tbody = byId("examRowsBody");
    clearEl(tbody);
    exam.students.forEach(function (st) {
      addExamScoreRow(st);
    });

    switchAdminSubTab("exams");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function deleteExamById(examId) {
    const exam = state.draft.exams.find(function (e) { return e.id === examId; });
    if (!exam) return;
    if (!window.confirm("آیا از حذف آزمون «" + exam.name + "» از پیش‌نویس مطمئن هستید؟")) {
      return;
    }
    state.draft.exams = state.draft.exams.filter(function (e) { return e.id !== examId; });
    state.ui.expandedExamIds.delete(examId);
    if (state.ui.editingExamId === examId) {
      resetExamForm();
    }
    saveDraftToStorage();
    renderAdminAll();
    showNotice("آزمون «" + exam.name + "» حذف شد.", "info");
  }

  function renderAdminExamsList() {
    const container = byId("adminExamsList");
    const countLabel = byId("examCountLabel");
    clearEl(container);

    const exams = state.draft.exams.map(computeExamResults);
    countLabel.textContent = formatFaNumber(exams.length) + " آزمون";

    if (!exams.length) {
      container.appendChild(createEl("div", { className: "empty-state" }, [
        createEl("p", { text: "هنوز آزمونی در پیش‌نویس ثبت نشده است. می‌توانید آزمون جدید بسازید یا از دکمه «بارگذاری از نسخه منتشرشده» استفاده کنید." })
      ]));
      return;
    }

    exams.forEach(function (exam) {
      const isExpanded = state.ui.expandedExamIds.has(exam.id);
      const card = createEl("div", { className: "admin-exam-card" }, [
        createEl("div", { className: "admin-exam-top" }, [
          createEl("div", null, [
            createEl("h4", { className: "admin-exam-title", text: exam.name }),
            createEl("span", { className: "exam-date-badge", text: "تاریخ: " + exam.date })
          ]),
          createEl("div", { className: "actions-row" }, [
            createEl("button", {
              className: "btn btn-ghost btn-sm",
              text: isExpanded ? "بستن جدول رتبه‌بندی" : "مشاهده رتبه‌بندی کلاس",
              attrs: { type: "button" },
              on: {
                click: function () {
                  if (state.ui.expandedExamIds.has(exam.id)) {
                    state.ui.expandedExamIds.delete(exam.id);
                  } else {
                    state.ui.expandedExamIds.add(exam.id);
                  }
                  renderAdminExamsList();
                }
              }
            }),
            createEl("button", {
              className: "btn btn-secondary btn-sm",
              text: "ویرایش",
              attrs: { type: "button" },
              on: { click: function () { startEditExam(exam.id); } }
            }),
            createEl("button", {
              className: "btn btn-danger btn-sm",
              text: "حذف",
              attrs: { type: "button" },
              on: { click: function () { deleteExamById(exam.id); } }
            })
          ])
        ]),
        createEl("div", { className: "admin-exam-metrics" }, [
          createEl("span", { text: "شرکت‌کنندگان: " + formatFaNumber(exam.participantCount) + " نفر" }),
          createEl("span", { text: "سؤالات: ریاضی " + formatFaNumber(exam.mathTotal) + " / علوم " + formatFaNumber(exam.scienceTotal) }),
          createEl("span", { text: "میانگین ریاضی: " + formatPercent(exam.averages.mathWithPenalty) }),
          createEl("span", { text: "میانگین علوم: " + formatPercent(exam.averages.scienceWithPenalty) }),
          createEl("span", { text: "میانگین کلی: " + formatPercent(exam.averages.overallWithPenalty) })
        ])
      ]);

      if (isExpanded) {
        const sortedByRank = exam.students.slice().sort(function (a, b) {
          return a.overallRank - b.overallRank;
        });

        const tbody = createEl("tbody");
        sortedByRank.forEach(function (st) {
          tbody.appendChild(createEl("tr", null, [
            createEl("td", null, [createEl("span", { className: "rank-badge", text: formatFaNumber(st.overallRank) })]),
            createEl("td", { text: st.name }),
            createEl("td", { text: st.id }),
            createEl("td", { text: formatPercent(st.math.withPenalty) + " (رتبه " + formatFaNumber(st.math.rank) + ")" }),
            createEl("td", { text: formatPercent(st.science.withPenalty) + " (رتبه " + formatFaNumber(st.science.rank) + ")" }),
            createEl("td", null, [createEl("strong", { text: formatPercent(st.overallWithPenalty) })])
          ]));
        });

        const detailTable = createEl("table", { className: "data-table" }, [
          createEl("thead", null, [
            createEl("tr", null, [
              createEl("th", { text: "رتبه کل" }),
              createEl("th", { text: "نام دانش‌آموز" }),
              createEl("th", { text: "کد" }),
              createEl("th", { text: "ریاضی (با منفی)" }),
              createEl("th", { text: "علوم (با منفی)" }),
              createEl("th", { text: "میانگین کل" })
            ])
          ]),
          tbody
        ]);

        card.appendChild(createEl("div", { className: "exam-detail-drawer" }, [
          createEl("div", { className: "table-wrap" }, [detailTable])
        ]));
      }

      container.appendChild(card);
    });
  }

  /* ==================== پارسر CSV و Excel (SheetJS) با پیش‌نمایش ==================== */
  function parseCsvMatrix(text) {
    const cleaned = String(text || "").replace(/^\uFEFF/, "");
    const rows = [];
    let currentRow = [];
    let currentField = "";
    let inQuotes = false;

    for (let i = 0; i < cleaned.length; i++) {
      const ch = cleaned[i];
      const next = cleaned[i + 1];

      if (inQuotes) {
        if (ch === '"' && next === '"') {
          currentField += '"';
          i += 1;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          currentField += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === "," || ch === ";" || ch === "\t") {
          currentRow.push(currentField.trim());
          currentField = "";
        } else if (ch === "\r" && next === "\n") {
          currentRow.push(currentField.trim());
          rows.push(currentRow);
          currentRow = [];
          currentField = "";
          i += 1;
        } else if (ch === "\n" || ch === "\r") {
          currentRow.push(currentField.trim());
          rows.push(currentRow);
          currentRow = [];
          currentField = "";
        } else {
          currentField += ch;
        }
      }
    }

    if (currentField.length > 0 || currentRow.length > 0) {
      currentRow.push(currentField.trim());
      rows.push(currentRow);
    }

    return rows.filter(function (row) {
      return row.some(function (cell) { return String(cell).trim() !== ""; });
    });
  }

  function isHeaderRow(row) {
    if (!row || !row.length) return false;
    const joined = row.map(function (c) { return String(c || "").toLowerCase(); }).join(" ");
    return /name|math_correct|science_correct|نام|شناسه|کد|ریاضی/.test(joined);
  }

  function mapMatrixToStudentPreview(matrix, mathTotal, scienceTotal) {
    if (!matrix || !matrix.length) {
      return {
        validRows: [],
        previewRows: [],
        errors: ["فایل خالی است و هیچ داده‌ای در آن یافت نشد."]
      };
    }

    const startIdx = isHeaderRow(matrix[0]) ? 1 : 0;
    const errors = [];
    const validRows = [];
    const previewRows = [];
    const seenIds = new Set();

    if (mathTotal === null || scienceTotal === null) {
      errors.push("تعداد سؤالات ریاضی و علوم باید عدد صحیح مثبت باشند.");
      return { validRows: [], previewRows: [], errors: errors };
    }

    for (let i = startIdx; i < matrix.length; i++) {
      const row = matrix[i].map(function (cell) { return String(cell === null || cell === undefined ? "" : cell).trim(); });
      if (row.every(function (c) { return c === ""; })) continue;

      const lineNo = i + 1;
      if (row.length < 8) {
        const msg = "ردیف " + lineNo + ": تعداد ستون‌ها کمتر از ۸ است (باید ۸ ستون مطابق قالب داشته باشد).";
        errors.push(msg);
        previewRows.push({
          lineNo: lineNo,
          raw: row,
          valid: false,
          error: msg
        });
        continue;
      }

      const candidate = {
        name: row[0],
        id: row[1],
        math: { correct: row[2], wrong: row[3], blank: row[4] },
        science: { correct: row[5], wrong: row[6], blank: row[7] }
      };

      const check = validateStudentRecord(candidate, mathTotal, scienceTotal, "ردیف " + lineNo);
      if (!check.valid) {
        check.errors.forEach(function (e) { errors.push(e); });
        previewRows.push({
          lineNo: lineNo,
          raw: row,
          valid: false,
          error: check.errors.join(" | ")
        });
      } else {
        const normId = normalizeStudentId(check.student.id);
        if (seenIds.has(normId)) {
          const dupMsg = "ردیف " + lineNo + ": کد دانش‌آموز «" + check.student.id + "» در فایل تکراری است.";
          errors.push(dupMsg);
          previewRows.push({
            lineNo: lineNo,
            raw: row,
            valid: false,
            error: dupMsg
          });
        } else {
          seenIds.add(normId);
          validRows.push(check.student);
          previewRows.push({
            lineNo: lineNo,
            raw: row,
            valid: true,
            student: check.student,
            error: ""
          });
        }
      }
    }

    if (!previewRows.length) {
      errors.push("هیچ ردیف دانش‌آموزی بعد از سرتیتر یافت نشد.");
    }

    return {
      validRows: validRows,
      previewRows: previewRows,
      errors: errors
    };
  }

  function loadSheetJS() {
    if (window.XLSX) return Promise.resolve(window.XLSX);
    return new Promise(function (resolve, reject) {
      const script = document.createElement("script");
      script.src = CONFIG.SHEETJS_CDN;
      script.onload = function () {
        if (window.XLSX) resolve(window.XLSX);
        else reject(new Error("کتابخانه SheetJS پس از بارگذاری در دسترس قرار نگرفت."));
      };
      script.onerror = function () {
        reject(new Error("بارگذاری کتابخانه SheetJS برای خواندن Excel ناموفق بود؛ اتصال اینترنت را بررسی کنید."));
      };
      document.head.appendChild(script);
    });
  }

  function handleApplyBulkPaste() {
    const text = byId("bulkCsvInput").value;
    const mathTotal = parsePositiveInt(byId("mathTotalInput").value);
    const scienceTotal = parsePositiveInt(byId("scienceTotalInput").value);
    const errBox = byId("examFormErrors");

    const matrix = parseCsvMatrix(text);
    const parsed = mapMatrixToStudentPreview(matrix, mathTotal, scienceTotal);

    if (parsed.errors.length) {
      renderErrorList(errBox, parsed.errors);
      return;
    }

    renderErrorList(errBox, []);
    const tbody = byId("examRowsBody");
    clearEl(tbody);
    parsed.validRows.forEach(function (st) {
      addExamScoreRow(st);
    });
    byId("bulkPasteBox").classList.add("hidden");
    showNotice(formatFaNumber(parsed.validRows.length) + " دانش‌آموز با موفقیت به جدول آزمون منتقل شد.", "success");
  }

  async function handleImportFile(file) {
    if (!file) return;
    const fileName = file.name || "";
    const lowerName = fileName.toLowerCase();

    try {
      if (lowerName.endsWith(".json")) {
        const text = await file.text();
        let parsedJson;
        try {
          parsedJson = JSON.parse(text);
        } catch (err) {
          throw new Error("فایل JSON ساختار نحوی معتبر ندارد.");
        }
        const validation = validateDataset(parsedJson);
        state.ui.pendingImport = {
          kind: "json",
          fileName: fileName,
          validation: validation
        };
        renderImportPreview();
      } else if (lowerName.endsWith(".csv")) {
        const text = await file.text();
        const matrix = parseCsvMatrix(text);
        prepareTabularImportPreview(fileName, matrix);
      } else if (lowerName.endsWith(".xlsx") || lowerName.endsWith(".xls")) {
        showNotice("در حال بارگذاری و خواندن فایل Excel...", "info");
        const XLSX = await loadSheetJS();
        const buffer = await file.arrayBuffer();
        const workbook = XLSX.read(buffer, { type: "array" });
        if (!workbook.SheetNames || !workbook.SheetNames.length) {
          throw new Error("فایل Excel هیچ برگه‌ای (Sheet) ندارد.");
        }
        const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
        const matrix = XLSX.utils.sheet_to_json(firstSheet, { header: 1, defval: "" });
        prepareTabularImportPreview(fileName, matrix);
      } else {
        throw new Error("فرمت فایل پشتیبانی نمی‌شود. فقط فایل‌های .xlsx، .xls، .csv و .json مجاز هستند.");
      }
    } catch (err) {
      clearImportPreview();
      const section = byId("importPreviewSection");
      section.classList.remove("hidden");
      byId("importPreviewSummary").textContent = "خطا در پردازش فایل «" + fileName + "»";
      renderErrorList(byId("importPreviewErrors"), [err && err.message ? err.message : "خطای ناشناخته در خواندن فایل."]);
    }
  }

  function prepareTabularImportPreview(fileName, matrix) {
    const mathTotal = parsePositiveInt(byId("importMathTotal").value);
    const scienceTotal = parsePositiveInt(byId("importScienceTotal").value);
    const parsed = mapMatrixToStudentPreview(matrix, mathTotal, scienceTotal);

    state.ui.pendingImport = {
      kind: "tabular",
      fileName: fileName,
      matrix: matrix,
      mathTotal: mathTotal,
      scienceTotal: scienceTotal,
      parsed: parsed
    };
    renderImportPreview();
  }

  function revalidatePendingTabularImport() {
    if (!state.ui.pendingImport || state.ui.pendingImport.kind !== "tabular") return;
    prepareTabularImportPreview(state.ui.pendingImport.fileName, state.ui.pendingImport.matrix);
  }

  function clearImportPreview() {
    state.ui.pendingImport = null;
    byId("importPreviewSection").classList.add("hidden");
    clearEl(byId("importPreviewContent"));
    clearEl(byId("importConfirmActions"));
    renderErrorList(byId("importPreviewErrors"), []);
  }

  function renderImportPreview() {
    const pending = state.ui.pendingImport;
    if (!pending) return;

    const section = byId("importPreviewSection");
    const summaryEl = byId("importPreviewSummary");
    const errEl = byId("importPreviewErrors");
    const contentEl = byId("importPreviewContent");
    const actionsEl = byId("importConfirmActions");

    section.classList.remove("hidden");
    clearEl(contentEl);
    clearEl(actionsEl);

    if (pending.kind === "json") {
      const v = pending.validation;
      byId("importPreviewTitle").textContent = "پیش‌نمایش فایل JSON: " + pending.fileName;

      if (!v.valid) {
        summaryEl.className = "alert alert-warning";
        summaryEl.textContent = "فایل JSON دارای خطا است و پیش از اصلاح قابل ثبت نیست.";
        renderErrorList(errEl, v.errors);
        return;
      }

      renderErrorList(errEl, []);
      summaryEl.className = "alert alert-success";
      summaryEl.textContent =
        "فایل JSON معتبر است: شامل " + formatFaNumber(v.exams.length) + " آزمون آماده ورود به پیش‌نویس.";

      const tbody = createEl("tbody");
      v.exams.forEach(function (ex) {
        tbody.appendChild(createEl("tr", null, [
          createEl("td", { text: ex.name }),
          createEl("td", { text: ex.date }),
          createEl("td", { text: formatFaNumber(ex.mathTotal) }),
          createEl("td", { text: formatFaNumber(ex.scienceTotal) }),
          createEl("td", { text: formatFaNumber(ex.students.length) + " نفر" })
        ]));
      });

      contentEl.appendChild(createEl("table", { className: "data-table" }, [
        createEl("thead", null, [
          createEl("tr", null, [
            createEl("th", { text: "نام آزمون" }),
            createEl("th", { text: "تاریخ" }),
            createEl("th", { text: "سؤالات ریاضی" }),
            createEl("th", { text: "سؤالات علوم" }),
            createEl("th", { text: "تعداد دانش‌آموز" })
          ])
        ]),
        tbody
      ]));

      actionsEl.appendChild(createEl("button", {
        className: "btn btn-primary",
        text: "تأیید و جایگزینی در پیش‌نویس",
        attrs: { type: "button" },
        on: {
          click: function () {
            state.draft.exams = v.exams;
            state.draft.students = v.students;
            resetExamForm();
            saveDraftToStorage();
            renderAdminAll();
            clearImportPreview();
            showNotice("اطلاعات فایل JSON با موفقیت جایگزین پیش‌نویس شد.", "success");
          }
        }
      }));

      actionsEl.appendChild(createEl("button", {
        className: "btn btn-secondary",
        text: "ادغام با آزمون‌های فعلی پیش‌نویس",
        attrs: { type: "button" },
        on: {
          click: function () {
            const existingMap = new Map();
            state.draft.exams.forEach(function (ex) { existingMap.set(ex.id, ex); });
            v.exams.forEach(function (ex) { existingMap.set(ex.id, ex); });
            state.draft.exams = Array.from(existingMap.values());
            saveDraftToStorage();
            renderAdminAll();
            clearImportPreview();
            showNotice("آزمون‌های فایل JSON با پیش‌نویس فعلی ادغام شدند.", "success");
          }
        }
      }));
      return;
    }

    // پیش‌نمایش فایل جدولی (CSV / Excel)
    const p = pending.parsed;
    byId("importPreviewTitle").textContent = "پیش‌نمایش فایل: " + pending.fileName;
    const hasErrors = p.errors.length > 0;

    summaryEl.className = hasErrors ? "alert alert-warning" : "alert alert-success";
    summaryEl.textContent = hasErrors
      ? "تعداد ردیف بررسی‌شده: " + formatFaNumber(p.previewRows.length) + " — دارای " + formatFaNumber(p.errors.length) + " خطا. پس از اصلاح فایل یا تعداد سؤالات، دوباره بررسی کنید."
      : "همه " + formatFaNumber(p.validRows.length) + " ردیف دانش‌آموز کاملاً معتبر و آماده ثبت هستند.";

    renderErrorList(errEl, p.errors);

    if (p.previewRows.length) {
      const tbody = createEl("tbody");
      p.previewRows.forEach(function (item) {
        const r = item.raw;
        tbody.appendChild(createEl("tr", null, [
          createEl("td", { text: formatFaNumber(item.lineNo) }),
          createEl("td", { text: r[0] || "—" }),
          createEl("td", { text: r[1] || "—" }),
          createEl("td", { text: (r[2] || "—") + " / " + (r[3] || "—") + " / " + (r[4] || "—") }),
          createEl("td", { text: (r[5] || "—") + " / " + (r[6] || "—") + " / " + (r[7] || "—") }),
          createEl("td", null, [
            createEl("span", {
              className: "row-status " + (item.valid ? "ok" : "bad"),
              text: item.valid ? "معتبر" : "خطا"
            })
          ])
        ]));
      });

      contentEl.appendChild(createEl("table", { className: "data-table" }, [
        createEl("thead", null, [
          createEl("tr", null, [
            createEl("th", { text: "ردیف" }),
            createEl("th", { text: "نام" }),
            createEl("th", { text: "کد" }),
            createEl("th", { text: "ریاضی (د/غ/ن)" }),
            createEl("th", { text: "علوم (د/غ/ن)" }),
            createEl("th", { text: "وضعیت" })
          ])
        ]),
        tbody
      ]));
    }

    if (!hasErrors && p.validRows.length > 0) {
      actionsEl.appendChild(createEl("button", {
        className: "btn btn-primary",
        text: "تأیید و ثبت به‌عنوان آزمون جدید",
        attrs: { type: "button" },
        on: {
          click: function () {
            const examName = byId("importExamName").value.trim();
            const examDate = byId("importExamDate").value.trim();
            if (!examName || !examDate) {
              renderErrorList(errEl, ["لطفاً نام آزمون و تاریخ آزمون را در کادر بالا وارد کنید."]);
              return;
            }
            const newExam = {
              id: "exam_" + Date.now(),
              name: examName,
              date: examDate,
              mathTotal: pending.mathTotal,
              scienceTotal: pending.scienceTotal,
              students: p.validRows
            };
            state.draft.exams.unshift(newExam);
            saveDraftToStorage();
            renderAdminAll();
            clearImportPreview();
            byId("importExamName").value = "";
            byId("importExamDate").value = "";
            showNotice("آزمون «" + examName + "» از فایل وارد و در پیش‌نویس ثبت شد.", "success");
          }
        }
      }));

      actionsEl.appendChild(createEl("button", {
        className: "btn btn-secondary",
        text: "انتقال به فرم ویرایشگر آزمون",
        attrs: { type: "button" },
        on: {
          click: function () {
            resetExamForm();
            const examName = byId("importExamName").value.trim();
            const examDate = byId("importExamDate").value.trim();
            if (examName) byId("examNameInput").value = examName;
            if (examDate) byId("examDateInput").value = examDate;
            byId("mathTotalInput").value = String(pending.mathTotal);
            byId("scienceTotalInput").value = String(pending.scienceTotal);

            const tbody = byId("examRowsBody");
            clearEl(tbody);
            p.validRows.forEach(function (st) { addExamScoreRow(st); });
            clearImportPreview();
            switchAdminSubTab("exams");
            showNotice("اطلاعات فایل به فرم ویرایشگر آزمون منتقل شد.", "info");
          }
        }
      }));
    }
  }

  /* ==================== دانلودها و انتقال نسخه منتشرشده ==================== */
  function triggerFileDownload(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
  }

  function handleExportResultsJson() {
    if (!state.draft.exams.length) {
      if (!window.confirm("هیچ آزمونی در پیش‌نویس وجود ندارد. آیا فایل results.json خالی خروجی گرفته شود؟")) {
        return;
      }
    }
    const exportObj = buildExportableJsonObject();
    const text = JSON.stringify(exportObj, null, 2);
    triggerFileDownload("results.json", text, "application/json;charset=utf-8");
    showNotice("فایل results.json آماده شد. برای انتشار به دانش‌آموزان، آن را در مخزن GitHub جایگزین کنید.", "success");
  }

  function handleDownloadSampleCsv() {
    const csv = [
      "name,id,math_correct,math_wrong,math_blank,science_correct,science_wrong,science_blank",
      "علی رضایی,A101,15,3,2,17,1,2",
      "محمد حسینی,A102,14,0,6,16,3,1",
      "سارا کریمی,A103,18,0,2,15,3,2",
      "زهرا احمدی,A104,12,6,2,14,3,3"
    ].join("\n") + "\n";
    triggerFileDownload("sample_students.csv", "\uFEFF" + csv, "text/csv;charset=utf-8");
  }

  function handleDownloadSampleJson() {
    const sample = {
      version: 1,
      updatedAt: new Date().toISOString(),
      exams: [
        {
          id: "exam_sample_1",
          name: "آزمون نمونه آذرماه",
          date: "1405/09/15",
          mathTotal: 20,
          scienceTotal: 20,
          students: [
            { id: "A101", name: "علی رضایی", math: { correct: 15, wrong: 3, blank: 2 }, science: { correct: 17, wrong: 1, blank: 2 } },
            { id: "A102", name: "محمد حسینی", math: { correct: 14, wrong: 0, blank: 6 }, science: { correct: 16, wrong: 3, blank: 1 } }
          ]
        }
      ]
    };
    triggerFileDownload("sample_results.json", JSON.stringify(sample, null, 2), "application/json;charset=utf-8");
  }

  async function handleLoadPublishedToDraft() {
    if (state.published.loadingPromise) {
      await state.published.loadingPromise;
    }
    if (!state.published.loaded) {
      const ok = await loadPublishedResults();
      if (!ok) {
        showNotice("دریافت نسخه منتشرشده results.json ممکن نشد.", "error");
        return;
      }
    }
    if (state.draft.exams.length > 0) {
      if (!window.confirm("پیش‌نویس فعلی با داده‌های نسخه منتشرشده (results.json) جایگزین شود؟")) {
        return;
      }
    }
    state.draft.exams = state.published.exams.map(function (ex) {
      return {
        id: ex.id,
        name: ex.name,
        date: ex.date,
        mathTotal: ex.mathTotal,
        scienceTotal: ex.scienceTotal,
        students: ex.students.map(function (st) {
          return {
            id: st.id,
            name: st.name,
            math: { correct: st.math.correct, wrong: st.math.wrong, blank: st.math.blank },
            science: { correct: st.science.correct, wrong: st.science.wrong, blank: st.science.blank }
          };
        })
      };
    });
    saveDraftToStorage();
    resetExamForm();
    renderAdminAll();
    showNotice("نسخه منتشرشده با موفقیت در پیش‌نویس پنل ادمین بارگذاری شد.", "success");
  }

  function handleResetDraft() {
    if (!window.confirm("همه آزمون‌ها و فهرست دانش‌آموزان در پیش‌نویس محلی پاک شوند؟ (روی فایل منتشرشده results.json اثری ندارد)")) {
      return;
    }
    state.draft.exams = [];
    state.draft.students = [];
    localStorage.removeItem(CONFIG.DRAFT_STORAGE_KEY);
    resetExamForm();
    cancelRosterEdit();
    renderAdminAll();
    showNotice("پیش‌نویس محلی پاک شد.", "info");
  }

  /* ==================== مدیریت فهرست دانش‌آموزان ==================== */
  function cancelRosterEdit() {
    state.ui.editingRosterId = null;
    byId("rosterFormTitle").textContent = "افزودن یا ویرایش دانش‌آموز";
    byId("saveRosterBtn").textContent = "ثبت دانش‌آموز";
    byId("cancelRosterEditBtn").classList.add("hidden");
    byId("rosterNameInput").value = "";
    byId("rosterIdInput").value = "";
    renderErrorList(byId("rosterFormError"), []);
  }

  function handleSaveRoster(event) {
    event.preventDefault();
    const name = byId("rosterNameInput").value.trim();
    const id = toEnglishDigits(byId("rosterIdInput").value).trim();
    const normNewId = normalizeStudentId(id);
    const errBox = byId("rosterFormError");

    const errors = [];
    if (!name) errors.push("نام دانش‌آموز را وارد کنید.");
    if (!id) errors.push("کد دانش‌آموز را وارد کنید.");

    const conflict = state.draft.students.find(function (st) {
      const stNorm = normalizeStudentId(st.id);
      if (state.ui.editingRosterId && stNorm === normalizeStudentId(state.ui.editingRosterId)) {
        return false;
      }
      return stNorm === normNewId;
    });
    if (conflict) {
      errors.push("کد دانش‌آموز «" + id + "» قبلاً برای «" + conflict.name + "» ثبت شده است.");
    }

    if (errors.length) {
      renderErrorList(errBox, errors);
      return;
    }

    renderErrorList(errBox, []);

    if (state.ui.editingRosterId) {
      const oldNorm = normalizeStudentId(state.ui.editingRosterId);
      state.draft.students = state.draft.students.map(function (st) {
        return normalizeStudentId(st.id) === oldNorm ? { id: id, name: name } : st;
      });
      // همگام‌سازی نام و کد جدید در آزمون‌های پیش‌نویس
      state.draft.exams.forEach(function (ex) {
        ex.students.forEach(function (st) {
          if (normalizeStudentId(st.id) === oldNorm) {
            st.id = id;
            st.name = name;
          }
        });
      });
      showNotice("مشخصات دانش‌آموز «" + name + "» بروزرسانی شد.", "success");
    } else {
      state.draft.students.push({ id: id, name: name });
      showNotice("دانش‌آموز «" + name + "» به فهرست کلاس اضافه شد.", "success");
    }

    saveDraftToStorage();
    cancelRosterEdit();
    renderAdminAll();
  }

  function startEditRoster(studentId) {
    const norm = normalizeStudentId(studentId);
    const st = state.draft.students.find(function (s) { return normalizeStudentId(s.id) === norm; });
    if (!st) return;
    state.ui.editingRosterId = st.id;
    byId("rosterFormTitle").textContent = "ویرایش مشخصات دانش‌آموز: " + st.name;
    byId("saveRosterBtn").textContent = "ذخیره تغییرات";
    byId("cancelRosterEditBtn").classList.remove("hidden");
    byId("rosterNameInput").value = st.name;
    byId("rosterIdInput").value = st.id;
    renderErrorList(byId("rosterFormError"), []);
  }

  function deleteRosterStudent(studentId) {
    const norm = normalizeStudentId(studentId);
    const st = state.draft.students.find(function (s) { return normalizeStudentId(s.id) === norm; });
    if (!st) return;

    const appearsInExams = state.draft.exams.filter(function (ex) {
      return ex.students.some(function (s) { return normalizeStudentId(s.id) === norm; });
    }).length;

    let msg = "دانش‌آموز «" + st.name + "» (" + st.id + ") از فهرست حذف شود؟";
    if (appearsInExams > 0) {
      msg += "\nتوجه: این دانش‌آموز در " + formatFaNumber(appearsInExams) + " آزمون پیش‌نویس حضور دارد و رکورد او از آزمون‌هایی که بیش از یک شرکت‌کننده دارند نیز حذف خواهد شد.";
    }

    if (!window.confirm(msg)) return;

    const blockingExam = state.draft.exams.find(function (ex) {
      return ex.students.length === 1 && normalizeStudentId(ex.students[0].id) === norm;
    });
    if (blockingExam) {
      showNotice("این دانش‌آموز تنها شرکت‌کننده آزمون «" + blockingExam.name + "» است؛ ابتدا آن آزمون را ویرایش یا حذف کنید.", "warning");
      return;
    }

    state.draft.exams.forEach(function (ex) {
      ex.students = ex.students.filter(function (s) { return normalizeStudentId(s.id) !== norm; });
    });
    state.draft.students = state.draft.students.filter(function (s) { return normalizeStudentId(s.id) !== norm; });

    if (state.ui.editingRosterId && normalizeStudentId(state.ui.editingRosterId) === norm) {
      cancelRosterEdit();
    }

    saveDraftToStorage();
    renderAdminAll();
    showNotice("دانش‌آموز «" + st.name + "» حذف شد.", "info");
  }

  function renderRosterTable() {
    const container = byId("rosterTableContainer");
    clearEl(container);

    const query = normalizeStudentId(byId("rosterSearchInput").value);
    const computedExams = state.draft.exams.map(computeExamResults);

    const filtered = state.draft.students.filter(function (st) {
      if (!query) return true;
      return (
        normalizeStudentId(st.id).indexOf(query) !== -1 ||
        st.name.toLowerCase().indexOf(byId("rosterSearchInput").value.trim().toLowerCase()) !== -1
      );
    });

    if (!filtered.length) {
      container.appendChild(createEl("div", { className: "empty-state" }, [
        createEl("p", { text: "دانش‌آموزی برای نمایش وجود ندارد." })
      ]));
      return;
    }

    const tbody = createEl("tbody");
    filtered.forEach(function (st) {
      const norm = normalizeStudentId(st.id);
      const scores = [];
      computedExams.forEach(function (ex) {
        const found = ex.students.find(function (s) { return normalizeStudentId(s.id) === norm; });
        if (found) scores.push(found.overallWithPenalty);
      });
      const avg = scores.length
        ? scores.reduce(function (a, b) { return a + b; }, 0) / scores.length
        : null;

      tbody.appendChild(createEl("tr", null, [
        createEl("td", { text: st.name }),
        createEl("td", { text: st.id }),
        createEl("td", { text: formatFaNumber(scores.length) }),
        createEl("td", { text: avg !== null ? formatPercent(avg) : "—" }),
        createEl("td", null, [
          createEl("div", { className: "actions-row", style: { justifyContent: "center" } }, [
            createEl("button", {
              className: "btn btn-secondary btn-sm",
              text: "ویرایش",
              attrs: { type: "button" },
              on: { click: function () { startEditRoster(st.id); } }
            }),
            createEl("button", {
              className: "btn btn-danger btn-sm",
              text: "حذف",
              attrs: { type: "button" },
              on: { click: function () { deleteRosterStudent(st.id); } }
            })
          ])
        ])
      ]));
    });

    container.appendChild(createEl("table", { className: "data-table" }, [
      createEl("thead", null, [
        createEl("tr", null, [
          createEl("th", { text: "نام دانش‌آموز" }),
          createEl("th", { text: "کد اختصاصی" }),
          createEl("th", { text: "تعداد آزمون" }),
          createEl("th", { text: "میانگین کل (با منفی)" }),
          createEl("th", { text: "عملیات" })
        ])
      ]),
      tbody
    ]));
  }

  /* ==================== اتصال رویدادها و راه‌اندازی ==================== */
  function bindEvents() {
    // تب‌های اصلی
    byId("studentTabBtn").addEventListener("click", function () { switchMainTab("student"); });
    byId("adminTabBtn").addEventListener("click", function () { switchMainTab("admin"); });

    // پنل دانش‌آموز
    byId("studentSearchForm").addEventListener("submit", handleStudentSearch);
    byId("refreshPublishedBtn").addEventListener("click", async function () {
      const ok = await loadPublishedResults();
      if (ok && byId("studentCodeInput").value.trim()) {
        await handleStudentSearch();
      }
    });

    // ورود و خروج مدیر
    byId("adminLoginForm").addEventListener("submit", handleAdminLogin);
    byId("adminLogoutBtn").addEventListener("click", handleAdminLogout);

    // دکمه‌های سریع داشبورد
    byId("quickExportBtn").addEventListener("click", handleExportResultsJson);
    byId("loadPublishedToDraftBtn").addEventListener("click", handleLoadPublishedToDraft);

    // زیرتب‌های مدیریت
    byId("subTabExamsBtn").addEventListener("click", function () { switchAdminSubTab("exams"); });
    byId("subTabImportBtn").addEventListener("click", function () { switchAdminSubTab("import"); });
    byId("subTabStudentsBtn").addEventListener("click", function () { switchAdminSubTab("students"); });

    // فرم آزمون
    byId("examEditorForm").addEventListener("submit", handleSaveExam);
    byId("addScoreRowBtn").addEventListener("click", function () { addExamScoreRow(); });
    byId("fillFromRosterBtn").addEventListener("click", fillExamTableFromRoster);
    byId("resetExamFormBtn").addEventListener("click", resetExamForm);
    byId("cancelEditExamBtn").addEventListener("click", resetExamForm);
    byId("mathTotalInput").addEventListener("input", refreshAllRowBadges);
    byId("scienceTotalInput").addEventListener("input", refreshAllRowBadges);

    // ورود گروهی متنی CSV
    byId("toggleBulkPasteBtn").addEventListener("click", function () {
      byId("bulkPasteBox").classList.toggle("hidden");
    });
    byId("closeBulkPasteBtn").addEventListener("click", function () {
      byId("bulkPasteBox").classList.add("hidden");
    });
    byId("applyBulkPasteBtn").addEventListener("click", handleApplyBulkPaste);

    // ورود فایل (Excel / CSV / JSON)
    const dropZone = byId("fileDropZone");
    const fileInput = byId("importFileInput");

    byId("chooseFileBtn").addEventListener("click", function () { fileInput.click(); });
    fileInput.addEventListener("change", function (e) {
      const file = e.target.files && e.target.files[0];
      if (file) handleImportFile(file);
      e.target.value = "";
    });

    dropZone.addEventListener("dragover", function (e) {
      e.preventDefault();
      dropZone.classList.add("drag-over");
    });
    dropZone.addEventListener("dragleave", function () {
      dropZone.classList.remove("drag-over");
    });
    dropZone.addEventListener("drop", function (e) {
      e.preventDefault();
      dropZone.classList.remove("drag-over");
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) handleImportFile(file);
    });

    byId("importMathTotal").addEventListener("input", revalidatePendingTabularImport);
    byId("importScienceTotal").addEventListener("input", revalidatePendingTabularImport);
    byId("clearImportPreviewBtn").addEventListener("click", clearImportPreview);
    byId("downloadSampleCsvBtn").addEventListener("click", handleDownloadSampleCsv);
    byId("downloadSampleJsonBtn").addEventListener("click", handleDownloadSampleJson);
    byId("exportResultsJsonBtn").addEventListener("click", handleExportResultsJson);
    byId("resetDraftBtn").addEventListener("click", handleResetDraft);

    // مدیریت فهرست دانش‌آموزان
    byId("rosterForm").addEventListener("submit", handleSaveRoster);
    byId("cancelRosterEditBtn").addEventListener("click", cancelRosterEdit);
    byId("rosterSearchInput").addEventListener("input", renderRosterTable);
  }

  async function init() {
    bindEvents();
    loadDraftFromStorage();
    await loadPublishedResults();

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js").catch(function () {
        // ثبت Service Worker در محیط file:// یا برخی مرورگرها ممکن است در دسترس نباشد
      });
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
