import { App, Plugin, PluginSettingTab, Setting } from "obsidian";
import {
  DEFAULT_SETTINGS,
  DirectionFilter,
  OpenStudyAiGeneratorParams,
  OpenTrainerParams,
  SrTrainerSettings,
  TrainerScope,
} from "./types";
import { SrTrainerModal } from "./modal";
import { StudyAiGenerateModal } from "./ai-generate-modal";
import { FsrsStore } from "./fsrs";
import { LemmatizeResult, lemmatizeEnglish } from "./examples";

function migrateSettings(raw: unknown): SrTrainerSettings {
  const source =
    raw && typeof raw === "object" ? (raw as Partial<SrTrainerSettings>) : {};
  return Object.assign({}, DEFAULT_SETTINGS, source);
}

class SrTrainerSettingTab extends PluginSettingTab {
  plugin: MySrTrainerPlugin;

  constructor(app: App, plugin: MySrTrainerPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Файл английских карточек")
      .setDesc("Путь к заметке со словами (по умолчанию: Words Cards)")
      .addText((text) =>
        text
          .setValue(this.plugin.settings.wordsFilePath)
          .onChange((val) => {
            this.plugin.settings.wordsFilePath = val.trim() || "Words Cards";
            this.plugin.requestSaveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Папка заметок книг")
      .setDesc("По умолчанию: Знания/Книги")
      .addText((text) =>
        text
          .setValue(this.plugin.settings.booksFolder)
          .onChange((val) => {
            this.plugin.settings.booksFolder = val.trim() || "Знания/Книги";
            this.plugin.requestSaveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Папка учебных колод")
      .setDesc("По умолчанию: Знания/Карточки")
      .addText((text) =>
        text
          .setValue(this.plugin.settings.studyDecksFolder)
          .onChange((val) => {
            this.plugin.settings.studyDecksFolder =
              val.trim() || "Знания/Карточки";
            this.plugin.requestSaveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Папка вложений учебных карточек")
      .setDesc(
        "Для изображений в учебных карточках (по умолчанию: Знания/Карточки/Вложения)"
      )
      .addText((text) =>
        text
          .setValue(this.plugin.settings.studyAttachmentsFolder)
          .onChange((val) => {
            this.plugin.settings.studyAttachmentsFolder =
              val.trim() || DEFAULT_SETTINGS.studyAttachmentsFolder;
            this.plugin.requestSaveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Папка ежедневника")
      .setDesc(
        "Для автоматической синхронизации поля карточек_пройдено (по умолчанию: Ежедневник)"
      )
      .addText((text) =>
        text
          .setValue(this.plugin.settings.diaryFolder)
          .onChange((val) => {
            this.plugin.settings.diaryFolder = val.trim() || "Ежедневник";
            this.plugin.requestSaveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Лимит новых английских слов за сессию")
      .setDesc("В режиме «По расписанию + новые» (по умолчанию: 25)")
      .addSlider((slider) =>
        slider
          .setLimits(5, 100, 5)
          .setValue(this.plugin.settings.englishNewSessionLimit)
          .setDynamicTooltip()
          .onChange((val) => {
            this.plugin.settings.englishNewSessionLimit = val;
            this.plugin.requestSaveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Лимит новых учебных карточек за сессию")
      .setDesc("В режиме «По расписанию + новые» (по умолчанию: 30)")
      .addSlider((slider) =>
        slider
          .setLimits(5, 100, 5)
          .setValue(this.plugin.settings.studyNewSessionLimit)
          .setDynamicTooltip()
          .onChange((val) => {
            this.plugin.settings.studyNewSessionLimit = val;
            this.plugin.requestSaveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Целевое запоминание FSRS (Английский)")
      .setDesc(
        "Вероятность вспомнить слово к моменту показа. Выше — чаще повторения (рекомендуется 88–90%)"
      )
      .addSlider((slider) =>
        slider
          .setLimits(80, 97, 1)
          .setValue(Math.round(this.plugin.settings.englishDesiredRetention * 100))
          .setDynamicTooltip()
          .onChange((val) => {
            this.plugin.settings.englishDesiredRetention = val / 100;
            this.plugin.requestSaveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Целевое запоминание FSRS (Учёба)")
      .setDesc(
        "Для экзаменов и плотного материала обычно ставят 90–94%"
      )
      .addSlider((slider) =>
        slider
          .setLimits(80, 97, 1)
          .setValue(Math.round(this.plugin.settings.studyDesiredRetention * 100))
          .setDynamicTooltip()
          .onChange((val) => {
            this.plugin.settings.studyDesiredRetention = val / 100;
            this.plugin.requestSaveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Перемешивать очередь карточек")
      .setDesc("Случайный порядок внутри повторений и новых слов")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.shuffleQueue)
          .onChange((val) => {
            this.plugin.settings.shuffleQueue = val;
            this.plugin.requestSaveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Разносить стороны карточки на разные дни")
      .setDesc(
        "Если пройдена одна сторона двусторонней карточки (EN → RU или RU → EN), вторая откладывается на следующий день"
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.burySiblings)
          .onChange((val) => {
            this.plugin.settings.burySiblings = val;
            this.plugin.requestSaveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Контекст-подсказка на стороне RU → EN")
      .setDesc(
        "Показывать сохранённый пример предложения до переворота со скрытым английским словом"
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.showMaskedExampleOnReverse)
          .onChange((val) => {
            this.plugin.settings.showMaskedExampleOnReverse = val;
            this.plugin.requestSaveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Автоозвучка английских слов")
      .setDesc(
        "Автоматически озвучивать слово при показе английской стороны карточки"
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.autoSpeakEnglish)
          .onChange((val) => {
            this.plugin.settings.autoSpeakEnglish = val;
            this.plugin.requestSaveSettings();
          })
      );
  }
}

export default class MySrTrainerPlugin extends Plugin {
  settings!: SrTrainerSettings;
  fsrsStore!: FsrsStore;
  private saveTimer: number | null = null;

  async onload() {
    this.settings = migrateSettings(await this.loadData());
    this.fsrsStore = new FsrsStore(this.app);
    await this.fsrsStore.reload();
    this.addSettingTab(new SrTrainerSettingTab(this.app, this));

    // Кнопка на левой панели (и в мобильном меню)
    this.addRibbonIcon("layers", "Открыть тренажёр карточек SR", () => {
      this.openTrainer({ scope: "english" });
    });

    // Протокол obsidian://my-sr?scope=english|study&mode=...&deck=...&book=...
    this.registerObsidianProtocolHandler("my-sr", (params) => {
      const scope: TrainerScope =
        params.scope === "study" ? "study" : "english";
      const validDirs = ["BOTH", "FORWARD", "REVERSE"];
      const validModes =
        scope === "study"
          ? ["DUE_AND_NEW", "CRAM_ALL", "DUE_ONLY", "NEW_ONLY", "HARD"]
          : ["DUE_AND_NEW", "DUE_ONLY", "NEW_ONLY", "HARD", "BOOK"];
      this.openTrainer({
        scope,
        mode:
          params.mode && validModes.includes(params.mode)
            ? params.mode
            : undefined,
        deckPath: params.deck,
        bookPath: params.book,
        directionFilter:
          params.dir && validDirs.includes(params.dir)
            ? (params.dir as DirectionFilter)
            : undefined,
      });
    });

    this.addCommand({
      id: "open-english-sr-trainer",
      name: "Тренировать английские слова (Words Cards)",
      callback: () => {
        this.openTrainer({ scope: "english" });
      },
    });

    this.addCommand({
      id: "open-study-sr-trainer",
      name: "Тренировать учебные карточки (Знания/Карточки)",
      callback: () => {
        this.openTrainer({ scope: "study" });
      },
    });

    this.addCommand({
      id: "generate-study-sr-cards-ai",
      name: "Сгенерировать учебные карточки по проекту (ИИ)",
      callback: () => {
        const active = this.app.workspace.getActiveFile();
        if (active && active.path.startsWith(this.settings.studyDecksFolder + "/")) {
          this.openStudyAiGenerator({ deckPath: active.path });
          return;
        }
        const firstDeck = this.app.vault
          .getMarkdownFiles()
          .find((f) => f.path.startsWith(this.settings.studyDecksFolder + "/"));
        this.openStudyAiGenerator({ deckPath: firstDeck?.path });
      },
    });
  }

  openTrainer(params?: OpenTrainerParams) {
    new SrTrainerModal(this.app, this, params).open();
  }

  async lemmatizeEnglish(rawInput: string): Promise<LemmatizeResult> {
    return lemmatizeEnglish(rawInput);
  }

  openStudyAiGenerator(params?: OpenStudyAiGeneratorParams) {
    new StudyAiGenerateModal(this.app, this, params ?? {}).open();
  }

  requestSaveSettings() {
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.saveData(this.settings);
    }, 300);
  }

  onunload() {
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
      void this.saveData(this.settings);
    }
    void this.fsrsStore?.flush();
  }
}