import { App, Component, Modal, Notice, TFile, setIcon } from "obsidian";
import type MySrTrainerPlugin from "./main";
import {
  AiCardDirectionMode,
  GeneratedStudyCardDraft,
  ProjectNotesCollection,
  StudyProjectOption,
  appendStudyCardsToDeck,
  collectProjectNotes,
  listStudyProjects,
  readExistingDeckCards,
  requestAiStudyCards,
  resolveDeckParentProject,
  sanitizeStudyCardField,
} from "./ai-study-cards";
import { resolveVaultFile } from "./parser";
import { renderStudySide } from "./render-side";
import { OpenStudyAiGeneratorParams, SrCard } from "./types";

export class StudyAiGenerateModal extends Modal {
  private plugin: MySrTrainerPlugin;
  private params: OpenStudyAiGeneratorParams;

  private deckFile: TFile | null = null;
  private deckTitle = "";
  private deckHasParentInFm = false;

  private projects: StudyProjectOption[] = [];
  private selectedProjectPath = "";
  private bindParentOnSave = false;

  private collection: ProjectNotesCollection | null = null;
  private existingCards: SrCard[] = [];

  private count = 10;
  private directionMode: AiCardDirectionMode = "auto";
  private focusPrompt = "";

  private drafts: GeneratedStudyCardDraft[] = [];
  private editingDraftId: string | null = null;

  private isScanning = false;
  private isGenerating = false;
  private isSaving = false;
  private statusText = "";
  private errorText = "";
  private lastModel = "";
  private lastSkippedDuplicates = 0;

  private previewComponent: Component | null = null;

  constructor(
    app: App,
    plugin: MySrTrainerPlugin,
    params: OpenStudyAiGeneratorParams
  ) {
    super(app);
    this.plugin = plugin;
    this.params = params;
  }

  async onOpen() {
    this.modalEl.addClass("my-sr-modal-container", "my-sr-ai-modal-container");
    this.containerEl.addClass("my-sr-overlay");
    this.contentEl.addClass("my-sr-modal", "my-sr-ai-modal");

    const chromeEls = this.containerEl.querySelectorAll<HTMLElement>(
      ".modal-header, .modal-title, .modal-close-button"
    );
    chromeEls.forEach((el) => {
      el.style.setProperty("display", "none", "important");
      el.style.setProperty("height", "0", "important");
      el.style.setProperty("min-height", "0", "important");
      el.style.setProperty("margin", "0", "important");
      el.style.setProperty("padding", "0", "important");
    });

    this.deckFile = this.params.deckPath
      ? resolveVaultFile(this.app, this.params.deckPath)
      : null;

    if (!this.deckFile) {
      this.errorText = "Не удалось найти файл темы карточек.";
      this.render();
      return;
    }

    const fm = this.app.metadataCache.getFileCache(this.deckFile)
      ?.frontmatter as Record<string, unknown> | undefined;
    this.deckTitle = String(
      fm?.["название_темы"] || this.deckFile.basename
    ).trim();
    if (Boolean(fm?.["двусторонние_по_умолчанию"])) {
      this.directionMode = "bi";
    }

    this.projects = listStudyProjects(this.app);
    const parentFile = resolveDeckParentProject(this.app, this.deckFile);
    this.deckHasParentInFm = Boolean(parentFile);

    if (this.params.projectPath) {
      const explicit = resolveVaultFile(this.app, this.params.projectPath);
      if (explicit) {
        this.selectedProjectPath = explicit.path;
        if (!this.projects.some((p) => p.path === explicit.path)) {
          this.projects.unshift({
            path: explicit.path,
            title: explicit.basename,
            isCompleted: false,
          });
        }
      }
    } else if (parentFile) {
      this.selectedProjectPath = parentFile.path;
      if (!this.projects.some((p) => p.path === parentFile.path)) {
        this.projects.unshift({
          path: parentFile.path,
          title: parentFile.basename,
          isCompleted: false,
        });
      }
    } else if (this.projects.length > 0) {
      this.selectedProjectPath = this.projects[0]?.path ?? "";
      this.bindParentOnSave = true;
    }

    this.existingCards = await readExistingDeckCards(this.app, this.deckFile);
    await this.scanSelectedProject();
  }

  onClose() {
    this.previewComponent?.unload();
    this.previewComponent = null;
    this.contentEl.empty();
  }

  private async scanSelectedProject() {
    this.collection = null;
    this.errorText = "";
    if (!this.selectedProjectPath) {
      this.render();
      return;
    }
    const rootFile = resolveVaultFile(this.app, this.selectedProjectPath);
    if (!rootFile) {
      this.errorText = "Выбранный файл проекта не найден.";
      this.render();
      return;
    }

    this.isScanning = true;
    this.render();
    try {
      this.collection = await collectProjectNotes(this.app, rootFile);
    } catch (err: unknown) {
      this.errorText =
        "Ошибка чтения заметок проекта: " +
        (err instanceof Error ? err.message : String(err));
    } finally {
      this.isScanning = false;
      this.render();
    }
  }

  private async runGenerate(appendMode: boolean) {
    if (this.isGenerating || !this.deckFile) return;
    if (!this.collection) {
      await this.scanSelectedProject();
    }
    if (!this.collection || this.collection.notes.length === 0) {
      this.errorText =
        "В выбранном проекте нет текстовых заметок для создания карточек.";
      this.render();
      return;
    }

    this.isGenerating = true;
    this.errorText = "";
    this.statusText = `Анализирую заметки (${this.collection.notes.length} шт.) и генерирую карточки…`;
    this.render();

    try {
      // Перечитываем актуальные карточки с диска + учитываем уже сгенерированные в этом окне
      const diskCards = await readExistingDeckCards(this.app, this.deckFile);
      this.existingCards = diskCards;

      const syntheticFromDrafts: SrCard[] = appendMode
        ? this.drafts.map((d, i) => ({
            uidKey: `draft:${i}`,
            scope: "study",
            deckPath: this.deckFile!.path,
            deckTitle: this.deckTitle,
            lineIndex: i,
            lineNumber: i + 1,
            question: d.question,
            answer: d.answer,
            exampleOrHint: d.hint,
            rawSourceWiki: null,
            sourceTarget: null,
            sourceCfi: null,
            resolvedBook: null,
            isBidirectional: d.isBi,
            expectedDirections: d.isBi ? 2 : 1,
            isUnscheduled: true,
            hasReviewedDirection: false,
            minEase: null,
            minInterval: null,
            dueCount: 0,
            srLineIndex: null,
            srOnNextLine: false,
            directions: [],
          }))
        : [];

      const res = await requestAiStudyCards(this.app, {
        deckTitle: this.deckTitle,
        projectName: this.collection.rootFile.basename,
        collection: this.collection,
        existingCards: [...diskCards, ...syntheticFromDrafts],
        count: this.count,
        directionMode: this.directionMode,
        focusPrompt: this.focusPrompt,
      });

      if (!res.ok) {
        this.errorText = res.error;
        this.statusText = "";
      } else {
        this.drafts = appendMode ? [...this.drafts, ...res.cards] : res.cards;
        this.lastModel = res.model;
        this.lastSkippedDuplicates = res.skippedDuplicates;
        this.editingDraftId = null;
        this.statusText = "";
      }
    } catch (err: unknown) {
      this.errorText =
        "Ошибка генерации: " +
        (err instanceof Error ? err.message : String(err));
      this.statusText = "";
    } finally {
      this.isGenerating = false;
      this.render();
    }
  }

  private async saveSelectedCards() {
    if (this.isSaving || !this.deckFile) return;
    const picked = this.drafts.filter((d) => d.selected);
    if (picked.length === 0) {
      new Notice("Выбери хотя бы одну карточку для сохранения.");
      return;
    }

    this.isSaving = true;
    this.render();

    try {
      const added = await appendStudyCardsToDeck(
        this.app,
        this.deckFile,
        picked
      );

      if (
        !this.deckHasParentInFm &&
        this.bindParentOnSave &&
        this.collection?.rootFile
      ) {
        const rootFile = this.collection.rootFile;
        const linkText = this.app.metadataCache.fileToLinktext(
          rootFile,
          this.deckFile.path
        );
        await this.app.fileManager.processFrontMatter(
          this.deckFile,
          (fm: Record<string, unknown>) => {
            if (!fm["родитель"]) {
              fm["родитель"] = `[[${linkText}]]`;
            }
          }
        );
      }

      new Notice(`Добавлено карточек в «${this.deckTitle}»: ${added}`);
      this.params.onSaved?.(added);
      this.close();
    } catch (err: unknown) {
      this.isSaving = false;
      this.errorText =
        "Ошибка сохранения: " +
        (err instanceof Error ? err.message : String(err));
      this.render();
    }
  }

  private createIconButton(
    parent: HTMLElement,
    icon: string,
    label: string,
    cls: string,
    title: string
  ): HTMLButtonElement {
    const btn = parent.createEl("button", {
      cls,
      attr: { type: "button", title, "aria-label": label || title },
    });
    const ico = btn.createSpan({ cls: "my-sr-ai-ico" });
    setIcon(ico, icon);
    if (label) btn.createSpan({ text: label });
    return btn;
  }

  private render() {
    const { contentEl } = this;
    this.previewComponent?.unload();
    this.previewComponent = new Component();
    this.previewComponent.load();
    contentEl.empty();

    // 1. Шапка
    const header = contentEl.createDiv("my-sr-ai-head");
    const headLeft = header.createDiv("my-sr-ai-head-left");
    const titleRow = headLeft.createDiv("my-sr-ai-title-row");
    const titleIco = titleRow.createSpan({ cls: "my-sr-ai-ico" });
    setIcon(titleIco, "sparkles");
    titleRow.createSpan({ text: "Генерация карточек" });

    headLeft.createDiv({
      cls: "my-sr-ai-sub",
      text: this.deckTitle
        ? `Тема: ${this.deckTitle} · в колоде уже ${this.existingCards.length}`
        : "Учебные карточки",
    });

    const closeBtn = this.createIconButton(
      header,
      "x",
      "",
      "my-sr-chip-btn my-sr-ai-close",
      "Закрыть"
    );
    closeBtn.onclick = () => this.close();

    // 2. Остров настроек генерации
    const controls = contentEl.createDiv("my-sr-ai-controls");

    const topRow = controls.createDiv("my-sr-ai-row");

    // Выбор проекта
    const projWrap = topRow.createDiv("my-sr-ai-field my-sr-ai-field-grow");
    projWrap.createSpan({ cls: "my-sr-ai-label", text: "Проект" });
    const projSel = projWrap.createEl("select", { cls: "dropdown" });
    if (this.projects.length === 0) {
      projSel.createEl("option", { text: "Проекты не найдены", value: "" });
    } else {
      for (const pr of this.projects) {
        const o = projSel.createEl("option", {
          text: pr.isCompleted ? `${pr.title} (завершён)` : pr.title,
          value: pr.path,
        });
        if (pr.path === this.selectedProjectPath) o.selected = true;
      }
    }
    projSel.disabled = this.isGenerating || this.isSaving;
    projSel.onchange = () => {
      this.selectedProjectPath = projSel.value;
      void this.scanSelectedProject();
    };

    // Количество
    const cntWrap = topRow.createDiv("my-sr-ai-field");
    cntWrap.createSpan({ cls: "my-sr-ai-label", text: "Кол-во" });
    const cntSel = cntWrap.createEl("select", { cls: "dropdown" });
    for (const n of [5, 10, 15, 20]) {
      const o = cntSel.createEl("option", { text: String(n), value: String(n) });
      if (this.count === n) o.selected = true;
    }
    cntSel.disabled = this.isGenerating || this.isSaving;
    cntSel.onchange = () => {
      this.count = Number(cntSel.value) || 10;
    };

    // Тип сторон
    const dirWrap = topRow.createDiv("my-sr-ai-field");
    dirWrap.createSpan({ cls: "my-sr-ai-label", text: "Формат" });
    const dirSel = dirWrap.createEl("select", { cls: "dropdown" });
    const dirOpts: Array<{ v: AiCardDirectionMode; t: string }> = [
      { v: "auto", t: "Авто (:: / :::)" },
      { v: "single", t: "Односторонние (::)" },
      { v: "bi", t: "Двусторонние (:::)" },
    ];
    for (const opt of dirOpts) {
      const o = dirSel.createEl("option", { text: opt.t, value: opt.v });
      if (this.directionMode === opt.v) o.selected = true;
    }
    dirSel.disabled = this.isGenerating || this.isSaving;
    dirSel.onchange = () => {
      this.directionMode = dirSel.value as AiCardDirectionMode;
    };

    // Строка фокуса + кнопка генерации
    const bottomRow = controls.createDiv("my-sr-ai-row");
    const focusInp = bottomRow.createEl("input", {
      cls: "my-sr-input my-sr-ai-focus-input",
      attr: {
        type: "text",
        value: this.focusPrompt,
        placeholder:
          "Уточнение (необязательно, например: упор на формулы и методику)",
      },
    });
    focusInp.disabled = this.isGenerating || this.isSaving;
    focusInp.oninput = () => {
      this.focusPrompt = focusInp.value;
    };
    focusInp.onkeydown = (e) => {
      if (e.key === "Enter" && !this.isGenerating && !this.isSaving) {
        e.preventDefault();
        void this.runGenerate(false);
      }
    };

    const genBtn = this.createIconButton(
      bottomRow,
      "sparkles",
      this.isGenerating
        ? "Генерирую…"
        : this.drafts.length > 0
          ? "Перегенерировать"
          : "Сгенерировать",
      "mod-cta my-sr-action-btn my-sr-ai-gen-btn",
      "Сгенерировать карточки по заметкам проекта"
    );
    genBtn.disabled =
      this.isGenerating ||
      this.isScanning ||
      this.isSaving ||
      !this.collection ||
      this.collection.notes.length === 0;
    genBtn.onclick = () => void this.runGenerate(false);

    if (this.drafts.length > 0) {
      const moreBtn = this.createIconButton(
        bottomRow,
        "plus",
        "Ещё",
        "my-sr-chip-btn",
        "Догенерировать ещё карточки без повторов"
      );
      moreBtn.disabled = this.isGenerating || this.isSaving;
      moreBtn.onclick = () => void this.runGenerate(true);
    }

    // Инфо-строка по собранному дереву заметок
    const infoBar = controls.createDiv("my-sr-ai-info-bar");
    if (this.isScanning) {
      infoBar.createSpan({ text: "Сканирую дерево заметок проекта…" });
    } else if (this.collection) {
      const kb = (this.collection.totalChars / 1000).toFixed(1).replace(".", ",");
      const truncNote = this.collection.truncated ? " · обрезано по лимиту" : "";
      infoBar.createSpan({
        text: `Найдено заметок с текстом: ${this.collection.notes.length} из ${this.collection.totalNotesFound} · ~${kb} тыс. симв.${truncNote}`,
      });

      if (!this.deckHasParentInFm) {
        const bindLabel = infoBar.createEl("label", {
          cls: "my-sr-ai-bind-check",
        });
        const chk = bindLabel.createEl("input", {
          attr: { type: "checkbox" },
        });
        chk.checked = this.bindParentOnSave;
        chk.onchange = () => {
          this.bindParentOnSave = chk.checked;
        };
        bindLabel.createSpan({ text: "Привязать проект к этой теме" });
      }
    } else {
      infoBar.createSpan({ text: "Выбери учебный проект выше." });
    }

    // 3. Статус / ошибка
    if (this.statusText) {
      contentEl.createDiv({ cls: "my-sr-ai-status", text: this.statusText });
    }
    if (this.errorText) {
      contentEl.createDiv({ cls: "my-sr-ai-error", text: this.errorText });
    }

    // 4. Область предпросмотра карточек
    const listWrap = contentEl.createDiv("my-sr-ai-list-wrap");

    if (this.drafts.length === 0) {
      const emptyBox = listWrap.createDiv("my-sr-ai-empty");
      emptyBox.createDiv({
        cls: "my-sr-ai-empty-title",
        text: this.isGenerating
          ? "ИИ читает заметки и составляет карточки…"
          : "Здесь появится предпросмотр карточек",
      });
      emptyBox.createDiv({
        cls: "my-sr-ai-empty-sub",
        text: "Перед записью в колоду ты сможешь снять лишние карточки, поправить текст или переключить двусторонность.",
      });
    } else {
      const listHead = listWrap.createDiv("my-sr-ai-list-head");
      const metaParts = [`Предложено: ${this.drafts.length}`];
      if (this.lastSkippedDuplicates > 0) {
        metaParts.push(`отсеяно дублей: ${this.lastSkippedDuplicates}`);
      }
      if (this.lastModel) {
        metaParts.push(this.lastModel);
      }
      listHead.createSpan({
        cls: "my-sr-ai-list-meta",
        text: metaParts.join(" · "),
      });

      const allSelected = this.drafts.every((d) => d.selected);
      const toggleAllBtn = listHead.createEl("button", {
        cls: "my-sr-chip-btn my-sr-ai-mini-btn",
        text: allSelected ? "Снять все" : "Выбрать все",
        attr: { type: "button" },
      });
      toggleAllBtn.onclick = () => {
        const next = !allSelected;
        for (const d of this.drafts) d.selected = next;
        this.render();
      };

      const cardsList = listWrap.createDiv("my-sr-ai-cards");

      for (const draft of this.drafts) {
        const cardEl = cardsList.createDiv(
          "my-sr-ai-card" + (draft.selected ? "" : " is-dimmed")
        );

        const cardTop = cardEl.createDiv("my-sr-ai-card-top");
        const checkWrap = cardTop.createEl("label", {
          cls: "my-sr-ai-card-check",
        });
        const cb = checkWrap.createEl("input", {
          attr: { type: "checkbox" },
        });
        cb.checked = draft.selected;
        cb.onchange = () => {
          draft.selected = cb.checked;
          this.render();
        };

        const badges = cardTop.createDiv("my-sr-ai-card-badges");
        if (draft.sourceNote) {
          badges.createSpan({
            cls: "my-sr-ai-source-pill",
            text: draft.sourceNote,
            attr: { title: `Источник: ${draft.sourceNote}` },
          });
        }

        const dirToggle = badges.createEl("button", {
          cls: "my-sr-chip-btn my-sr-ai-mini-btn",
          text: draft.isBi ? "⇄ :::" : "→ ::",
          attr: {
            type: "button",
            title: "Переключить односторонняя / двусторонняя",
          },
        });
        dirToggle.onclick = () => {
          draft.isBi = !draft.isBi;
          this.render();
        };

        const tools = cardTop.createDiv("my-sr-ai-card-tools");
        const isEditing = this.editingDraftId === draft.id;

        const editBtn = this.createIconButton(
          tools,
          isEditing ? "check" : "pencil",
          "",
          "my-sr-chip-btn my-sr-ai-icon-btn" + (isEditing ? " is-active" : ""),
          isEditing ? "Готово" : "Редактировать"
        );
        editBtn.onclick = () => {
          this.editingDraftId = isEditing ? null : draft.id;
          this.render();
        };

        const rmBtn = this.createIconButton(
          tools,
          "trash-2",
          "",
          "my-sr-chip-btn my-sr-ai-icon-btn",
          "Убрать из списка"
        );
        rmBtn.onclick = () => {
          this.drafts = this.drafts.filter((x) => x.id !== draft.id);
          if (this.editingDraftId === draft.id) this.editingDraftId = null;
          this.render();
        };

        if (isEditing) {
          const editBody = cardEl.createDiv("my-sr-ai-edit-body");
          const qArea = editBody.createEl("textarea", {
            cls: "my-sr-ai-textarea",
            attr: { rows: "2", placeholder: "Вопрос / термин *" },
          });
          qArea.value = draft.question;
          qArea.oninput = () => {
            draft.question = sanitizeStudyCardField(qArea.value);
          };

          const aArea = editBody.createEl("textarea", {
            cls: "my-sr-ai-textarea",
            attr: { rows: "2", placeholder: "Ответ / определение *" },
          });
          aArea.value = draft.answer;
          aArea.oninput = () => {
            draft.answer = sanitizeStudyCardField(aArea.value);
          };

          const hInp = editBody.createEl("input", {
            cls: "my-sr-input",
            attr: {
              type: "text",
              value: draft.hint,
              placeholder: "Пояснение на обороте (необязательно)",
            },
          });
          hInp.oninput = () => {
            draft.hint = sanitizeStudyCardField(hInp.value);
          };
        } else {
          const body = cardEl.createDiv("my-sr-ai-card-body");
          const qSlot = body.createDiv("my-sr-ai-side is-question");
          const aSlot = body.createDiv("my-sr-ai-side is-answer");

          if (this.previewComponent && this.deckFile) {
            const deckPath = this.deckFile.path;
            void renderStudySide(
              this.app,
              draft.question,
              deckPath,
              this.previewComponent
            ).then((el) => {
              el.addClass("my-sr-ai-side", "is-question");
              if (qSlot.isConnected) qSlot.replaceWith(el);
            });
            void renderStudySide(
              this.app,
              draft.answer,
              deckPath,
              this.previewComponent
            ).then((el) => {
              el.addClass("my-sr-ai-side", "is-answer");
              if (aSlot.isConnected) aSlot.replaceWith(el);
            });
          } else {
            qSlot.setText(draft.question);
            aSlot.setText(draft.answer);
          }

          if (draft.hint) {
            body.createDiv({
              cls: "my-sr-ai-hint",
              text: `Пояснение: ${draft.hint}`,
            });
          }
        }
      }
    }

    // 5. Нижняя панель сохранения
    const footer = contentEl.createDiv("my-sr-ai-footer");
    const selectedCount = this.drafts.filter((d) => d.selected).length;

    footer.createSpan({
      cls: "my-sr-ai-footer-info",
      text:
        this.drafts.length > 0
          ? `Выбрано: ${selectedCount} из ${this.drafts.length}`
          : "",
    });

    const footerActions = footer.createDiv("my-sr-ai-footer-actions");
    const cancelBtn = footerActions.createEl("button", {
      cls: "my-sr-chip-btn",
      text: "Отмена",
      attr: { type: "button" },
    });
    cancelBtn.onclick = () => this.close();

    const saveBtn = this.createIconButton(
      footerActions,
      "check",
      this.isSaving ? "Сохраняю…" : `Добавить выбранные (${selectedCount})`,
      "mod-cta my-sr-action-btn",
      "Сохранить выбранные карточки в файл колоды"
    );
    saveBtn.disabled =
      this.isSaving || this.isGenerating || selectedCount === 0;
    saveBtn.onclick = () => void this.saveSelectedCards();
  }
}