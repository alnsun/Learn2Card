import { ChangeEvent, useCallback, useEffect, useMemo, useState } from "react";
import { Card, Deck, Topic } from "./types";
import "./App.css";

type TopicFilter = "all" | string;
type ViewMode = "sequence" | "grid";
type NoticeTone = "success" | "error" | "info" | "warning";

interface Notice {
  tone: NoticeTone;
  message: string;
}

interface SanitizedSettings {
  topicThreshold: number;
  maxTopics: number;
  maxBullets: number;
  debug: boolean;
  warningMessage: string | null;
}

const DEFAULT_TOPIC_THRESHOLD = 0.75;
const DEFAULT_MAX_TOPICS = 5;
const DEFAULT_MAX_BULLETS = 5;
const API_ENDPOINT = "http://127.0.0.1:8000/api/process";
const DECK_ENDPOINT = "/deck.json";
const REQUEST_TIMEOUT_MS = 30000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readString = (value: unknown, fieldName: string) => {
  if (typeof value !== "string") {
    throw new Error(`${fieldName} 必须为字符串。`);
  }
  return value;
};

const readNumber = (value: unknown, fieldName: string) => {
  if (typeof value !== "number" || Number.isNaN(value)) {
    throw new Error(`${fieldName} 必须为数字。`);
  }
  return value;
};

const readStringArray = (value: unknown, fieldName: string) => {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error(`${fieldName} 必须为字符串数组。`);
  }
  return value;
};

const parseDeck = (value: unknown): Deck => {
  if (!isRecord(value)) {
    throw new Error("顶层 JSON 必须为对象。");
  }

  if (!Array.isArray(value.paragraphs)) {
    throw new Error("paragraphs 必须为数组。");
  }
  if (!Array.isArray(value.topics)) {
    throw new Error("topics 必须为数组。");
  }
  if (!Array.isArray(value.cards)) {
    throw new Error("cards 必须为数组。");
  }
  if (!isRecord(value.stats)) {
    throw new Error("stats 必须为对象。");
  }

  const paragraphs = value.paragraphs.map((item, index) => {
    if (!isRecord(item)) {
      throw new Error(`paragraphs[${index}] 必须为对象。`);
    }
    return {
      id: readString(item.id, `paragraphs[${index}].id`),
      text: readString(item.text, `paragraphs[${index}].text`),
      summary: readString(item.summary, `paragraphs[${index}].summary`),
      keywords: readStringArray(item.keywords, `paragraphs[${index}].keywords`),
      sourceIndex: readNumber(item.sourceIndex, `paragraphs[${index}].sourceIndex`),
    };
  });

  const topics = value.topics.map((item, index) => {
    if (!isRecord(item)) {
      throw new Error(`topics[${index}] 必须为对象。`);
    }
    return {
      id: readString(item.id, `topics[${index}].id`),
      title: readString(item.title, `topics[${index}].title`),
      memberIds: readStringArray(item.memberIds, `topics[${index}].memberIds`),
    };
  });

  const cards = value.cards.map((item, index) => {
    if (!isRecord(item)) {
      throw new Error(`cards[${index}] 必须为对象。`);
    }
    return {
      id: readString(item.id, `cards[${index}].id`),
      topicId: readString(item.topicId, `cards[${index}].topicId`),
      title: readString(item.title, `cards[${index}].title`),
      bullets: readStringArray(item.bullets, `cards[${index}].bullets`),
    };
  });

  const stats = {
    paragraphCount: readNumber(value.stats.paragraphCount, "stats.paragraphCount"),
    topicCount: readNumber(value.stats.topicCount, "stats.topicCount"),
    cardCount: readNumber(value.stats.cardCount, "stats.cardCount"),
  };

  if (stats.paragraphCount !== paragraphs.length) {
    throw new Error("stats.paragraphCount 与 paragraphs.length 不一致。");
  }
  if (stats.topicCount !== topics.length) {
    throw new Error("stats.topicCount 与 topics.length 不一致。");
  }
  if (stats.cardCount !== cards.length) {
    throw new Error("stats.cardCount 与 cards.length 不一致。");
  }

  const paragraphIds = new Set(paragraphs.map((paragraph) => paragraph.id));
  topics.forEach((topic, index) => {
    topic.memberIds.forEach((memberId) => {
      if (!paragraphIds.has(memberId)) {
        throw new Error(
          `topics[${index}].memberIds 包含不存在的段落 id：${memberId}。`,
        );
      }
    });
  });

  const topicIds = new Set(topics.map((topic) => topic.id));
  cards.forEach((card, index) => {
    if (!topicIds.has(card.topicId)) {
      throw new Error(`cards[${index}].topicId 指向不存在的主题：${card.topicId}。`);
    }
  });

  return {
    paragraphs,
    topics,
    cards,
    stats,
  };
};

const sanitizeSettings = (
  topicThreshold: number,
  maxTopics: number,
  maxBullets: number,
  debug: boolean,
): SanitizedSettings => {
  const warnings: string[] = [];

  const safeTopicThreshold =
    Number.isFinite(topicThreshold) && topicThreshold >= 0 && topicThreshold <= 1
      ? Number(topicThreshold.toFixed(2))
      : DEFAULT_TOPIC_THRESHOLD;
  if (safeTopicThreshold !== topicThreshold) {
    warnings.push(`分群阈值已恢复为默认值 ${DEFAULT_TOPIC_THRESHOLD}`);
  }

  const safeMaxTopics =
    Number.isInteger(maxTopics) && maxTopics >= 1 && maxTopics <= 10
      ? maxTopics
      : DEFAULT_MAX_TOPICS;
  if (safeMaxTopics !== maxTopics) {
    warnings.push(`最大主题数已恢复为默认值 ${DEFAULT_MAX_TOPICS}`);
  }

  const safeMaxBullets =
    Number.isInteger(maxBullets) && maxBullets >= 1 && maxBullets <= 5
      ? maxBullets
      : DEFAULT_MAX_BULLETS;
  if (safeMaxBullets !== maxBullets) {
    warnings.push(`每卡摘要数已恢复为默认值 ${DEFAULT_MAX_BULLETS}`);
  }

  return {
    topicThreshold: safeTopicThreshold,
    maxTopics: safeMaxTopics,
    maxBullets: safeMaxBullets,
    debug,
    warningMessage: warnings.length > 0 ? `参数超出范围，已自动调整：${warnings.join("；")}` : null,
  };
};

const extractBackendMessage = (payload: unknown, fallbackText: string) => {
  if (isRecord(payload)) {
    const candidateKeys = ["detail", "message", "error"];
    for (const key of candidateKeys) {
      const value = payload[key];
      if (typeof value === "string" && value.trim()) {
        return value.trim();
      }
    }
  }

  const trimmedText = fallbackText.trim();
  return trimmedText || null;
};

const resolveLoadDeckError = (error: unknown) => {
  if (error instanceof Error) {
    return error.message;
  }
  return "读取 deck.json 失败，请稍后重试。";
};

const App = () => {
  const [deck, setDeck] = useState<Deck | null>(null);
  const [isDeckLoading, setIsDeckLoading] = useState(true);
  const [isGenerating, setIsGenerating] = useState(false);
  const [currentTopicId, setCurrentTopicId] = useState<TopicFilter>("all");
  const [currentCardIndex, setCurrentCardIndex] = useState(0);
  const [viewMode, setViewMode] = useState<ViewMode>("sequence");
  const [inputText, setInputText] = useState("");
  const [selectedFileName, setSelectedFileName] = useState("");
  const [topicThreshold, setTopicThreshold] = useState(DEFAULT_TOPIC_THRESHOLD);
  const [maxTopics, setMaxTopics] = useState(DEFAULT_MAX_TOPICS);
  const [maxBullets, setMaxBullets] = useState(DEFAULT_MAX_BULLETS);
  const [debug, setDebug] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  const loadDeck = useCallback(
    async (silent = false) => {
      setIsDeckLoading(true);

      try {
        const response = await fetch(`${DECK_ENDPOINT}?t=${Date.now()}`, {
          cache: "no-store",
        });

        if (!response.ok) {
          if (response.status === 404) {
            throw new Error("找不到 deck.json，请先准备初始示例数据。");
          }
          throw new Error(`载入卡片失败（HTTP ${response.status}）。`);
        }

        const responseText = await response.text();
        let parsedJson: unknown;

        try {
          parsedJson = JSON.parse(responseText);
        } catch (error) {
          throw new Error(
            `deck.json 解析失败，请确认输出为合法 JSON。${
              error instanceof Error ? `（${error.message}）` : ""
            }`,
          );
        }

        const parsedDeck = parseDeck(parsedJson);
        setDeck(parsedDeck);

        if (!silent) {
          setNotice({
            tone: "info",
            message: `已重新载入 ${parsedDeck.stats.cardCount} 张卡片。`,
          });
        }

        return parsedDeck;
      } catch (error) {
        const message = resolveLoadDeckError(error);
        setNotice({
          tone: "error",
          message,
        });
        return null;
      } finally {
        setIsDeckLoading(false);
      }
    },
    [],
  );

  const visibleCards = useMemo(() => {
    if (!deck) {
      return [];
    }
    if (currentTopicId === "all") {
      return deck.cards;
    }
    return deck.cards.filter((card: Card) => card.topicId === currentTopicId);
  }, [currentTopicId, deck]);

  const totalCards = visibleCards.length;
  const currentCard = visibleCards[currentCardIndex];

  useEffect(() => {
    void loadDeck(true);
  }, [loadDeck]);

  useEffect(() => {
    if (!deck || currentTopicId === "all") {
      return;
    }

    const topicStillExists = deck.topics.some((topic) => topic.id === currentTopicId);
    if (!topicStillExists) {
      setCurrentTopicId("all");
      setCurrentCardIndex(0);
    }
  }, [currentTopicId, deck]);

  useEffect(() => {
    setCurrentCardIndex((prev) => {
      if (visibleCards.length === 0) {
        return 0;
      }
      return Math.min(prev, visibleCards.length - 1);
    });
  }, [visibleCards]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }

      if (viewMode !== "sequence") {
        return;
      }

      if (event.key === "ArrowLeft" && currentCardIndex > 0) {
        event.preventDefault();
        setCurrentCardIndex((prev) => Math.max(prev - 1, 0));
      }

      if (event.key === "ArrowRight" && currentCardIndex < totalCards - 1) {
        event.preventDefault();
        setCurrentCardIndex((prev) => Math.min(prev + 1, totalCards - 1));
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [currentCardIndex, totalCards, viewMode]);

  const resolveTopicTitle = () => {
    if (!deck) {
      return "全部主题";
    }
    if (currentTopicId === "all" && !currentCard) {
      return "全部主题";
    }
    const topicId =
      currentTopicId === "all" ? currentCard?.topicId : currentTopicId;
    const topic = deck.topics.find((item: Topic) => item.id === topicId);
    return topic?.title || "未命名主题";
  };

  const handleTopicChange = (topicId: TopicFilter) => {
    setCurrentTopicId(topicId);
    setCurrentCardIndex(0);
  };

  const handlePrev = () => {
    setCurrentCardIndex((prev) => Math.max(prev - 1, 0));
  };

  const handleNext = () => {
    setCurrentCardIndex((prev) => Math.min(prev + 1, totalCards - 1));
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) {
      return;
    }

    if (!/\.(txt|md)$/i.test(file.name)) {
      setNotice({
        tone: "error",
        message: "只支持上传 .txt 或 .md 文件，请重新选择。",
      });
      setSelectedFileName("");
      event.target.value = "";
      return;
    }

    const reader = new FileReader();

    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      setInputText(result);
      setSelectedFileName(file.name);
      setNotice({
        tone: "info",
        message: `已成功读取文件：${file.name}`,
      });
    };

    reader.onerror = () => {
      setNotice({
        tone: "error",
        message: "文件读取失败，请确认文件编码为 UTF-8 后再试。",
      });
    };

    reader.readAsText(file, "utf-8");
  };

  const handleGenerate = async () => {
    const text = inputText.trim();
    if (!text) {
      setNotice({
        tone: "error",
        message: "请输入文字内容，或先上传 .txt / .md 文件后再生成卡片。",
      });
      return;
    }

    const sanitized = sanitizeSettings(topicThreshold, maxTopics, maxBullets, debug);
    setTopicThreshold(sanitized.topicThreshold);
    setMaxTopics(sanitized.maxTopics);
    setMaxBullets(sanitized.maxBullets);
    setDebug(sanitized.debug);

    if (sanitized.warningMessage) {
      setNotice({
        tone: "warning",
        message: sanitized.warningMessage,
      });
    } else {
      setNotice({
        tone: "info",
        message: "正在呼叫 Backend 生成卡片，请稍候...",
      });
    }

    setIsGenerating(true);
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(API_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          text,
          topic_threshold: sanitized.topicThreshold,
          max_topics: sanitized.maxTopics,
          max_bullets: sanitized.maxBullets,
          debug: sanitized.debug,
        }),
        signal: controller.signal,
      });

      const responseText = await response.text();
      let payload: unknown = null;

      if (responseText.trim()) {
        try {
          payload = JSON.parse(responseText);
        } catch {
          payload = null;
        }
      }

      if (!response.ok) {
        const backendMessage = extractBackendMessage(payload, responseText);
        if (backendMessage) {
          throw new Error(backendMessage);
        }

        if (response.status === 400) {
          throw new Error("请求参数无效，请检查输入内容和参数范围。");
        }

        throw new Error(`Backend 处理失败（HTTP ${response.status}）。`);
      }

      const refreshedDeck = await loadDeck(true);
      if (!refreshedDeck) {
        throw new Error("Backend 已处理完成，但重新载入 deck.json 失败，请手动重试。");
      }
      const cardCount = refreshedDeck?.stats.cardCount ?? deck?.stats.cardCount ?? 0;
      const successMessage =
        extractBackendMessage(payload, "") || `已成功产生 ${cardCount} 张卡片。`;

      setNotice({
        tone: "success",
        message: successMessage,
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        setNotice({
          tone: "error",
          message: "请求超时，请稍后重试。",
        });
      } else if (error instanceof TypeError) {
        setNotice({
          tone: "error",
          message: "无法连接到 Backend，请确认 Backend 服务已启动。",
        });
      } else {
        setNotice({
          tone: "error",
          message:
            error instanceof Error ? error.message : "生成卡片失败，请稍后再试。",
        });
      }
    } finally {
      window.clearTimeout(timeoutId);
      setIsGenerating(false);
    }
  };

  const disablePrev = totalCards === 0 || currentCardIndex === 0;
  const disableNext = totalCards === 0 || currentCardIndex >= totalCards - 1;
  const stats = deck?.stats ?? {
    paragraphCount: 0,
    topicCount: 0,
    cardCount: 0,
  };
  const inputLength = inputText.trim().length;

  return (
    <div className="app">
      <div className="app-shell">
        <header className="app-header">
          <div className="app-title-group">
            <div className="app-title">文件归纳切卡机</div>
            <div className="app-subtitle">
              数据来源：<code>/deck.json</code>，前端会通过 HTTP API 请求 Backend 生成新卡片
            </div>
          </div>
          <div className="header-pill">Agent B · Frontend</div>
        </header>

        <section className="panel workbench">
          <div className="panel-title">输入内容与生成控制</div>
          <div className="workbench-grid">
            <div className="input-column">
              <label className="form-label" htmlFor="source-file">
                上传 .txt / .md 文件
              </label>
              <input
                id="source-file"
                className="file-input"
                type="file"
                accept=".txt,.md"
                onChange={handleFileChange}
              />
              <div className="helper-text">
                仅支持纯文字与 Markdown 文件，上传后会自动读入下方文本框。
              </div>

              {selectedFileName ? (
                <div className="selected-file">当前文件：{selectedFileName}</div>
              ) : null}

              <label className="form-label" htmlFor="source-text">
                或直接输入文字
              </label>
              <textarea
                id="source-text"
                className="text-input"
                value={inputText}
                onChange={(event) => setInputText(event.target.value)}
                placeholder="请贴上要处理的文字内容，或先上传 .txt / .md 文件。"
                rows={10}
              />
              <div className="helper-text">当前可提交字数：{inputLength}</div>
            </div>

            <div className="settings-column">
              <div className="setting-group">
                <div className="setting-row">
                  <label className="form-label" htmlFor="topic-threshold">
                    分群阈值
                  </label>
                  <span className="setting-value">{topicThreshold.toFixed(2)}</span>
                </div>
                <input
                  id="topic-threshold"
                  type="range"
                  min="0"
                  max="1"
                  step="0.05"
                  value={topicThreshold}
                  onChange={(event) => setTopicThreshold(Number(event.target.value))}
                />
                <div className="helper-text">数值越高，主题切分越细。</div>
              </div>

              <div className="setting-group">
                <label className="form-label" htmlFor="max-topics">
                  最大主题数
                </label>
                <input
                  id="max-topics"
                  className="number-input"
                  type="number"
                  min="1"
                  max="10"
                  value={maxTopics}
                  onChange={(event) => setMaxTopics(Number(event.target.value))}
                />
                <div className="helper-text">范围 1-10，限制最多生成多少个主题。</div>
              </div>

              <div className="setting-group">
                <label className="form-label" htmlFor="max-bullets">
                  每卡摘要数
                </label>
                <input
                  id="max-bullets"
                  className="number-input"
                  type="number"
                  min="1"
                  max="5"
                  value={maxBullets}
                  onChange={(event) => setMaxBullets(Number(event.target.value))}
                />
                <div className="helper-text">范围 1-5，控制每张卡片的要点数量。</div>
              </div>

              <label className="checkbox-row">
                <input
                  className="checkbox-input"
                  type="checkbox"
                  checked={debug}
                  onChange={(event) => setDebug(event.target.checked)}
                />
                <span>开启调试模式，显示更详细的处理信息</span>
              </label>

              <div className="action-row">
                <button
                  className="primary-button"
                  onClick={handleGenerate}
                  disabled={isGenerating}
                >
                  {isGenerating ? "生成中..." : "生成卡片"}
                </button>
                <button
                  className="secondary-button"
                  onClick={() => void loadDeck(false)}
                  disabled={isDeckLoading}
                >
                  {isDeckLoading ? "载入中..." : "重新载入卡片"}
                </button>
              </div>

              <div className="endpoint-tip">Backend API：{API_ENDPOINT}</div>
            </div>
          </div>

          {notice ? (
            <div className={`notice notice-${notice.tone}`}>{notice.message}</div>
          ) : null}
        </section>

        <div className="main-layout">
          <aside className="sidebar">
            <section className="panel panel-static">
              <div className="panel-title">统计信息</div>
              <div className="stats-grid">
                <div className="stat-item">
                  <div className="stat-label">段落数</div>
                  <div className="stat-value">{stats.paragraphCount}</div>
                </div>
                <div className="stat-item">
                  <div className="stat-label">主题数</div>
                  <div className="stat-value">{stats.topicCount}</div>
                </div>
                <div className="stat-item">
                  <div className="stat-label">卡片数</div>
                  <div className="stat-value">{stats.cardCount}</div>
                </div>
              </div>
            </section>

            <section className="panel">
              <div className="panel-title">主题跳转</div>
              <div className="topics-list">
                <button
                  className={`topic-button ${
                    currentTopicId === "all" ? "active" : ""
                  }`}
                  onClick={() => handleTopicChange("all")}
                >
                  全部主题
                </button>
                {deck?.topics.map((topic: Topic) => (
                  <button
                    key={topic.id}
                    className={`topic-button ${
                      currentTopicId === topic.id ? "active" : ""
                    }`}
                    onClick={() => handleTopicChange(topic.id)}
                  >
                    {topic.title || "未命名主题"}
                  </button>
                ))}
              </div>
            </section>
          </aside>

          <main className="main-panel">
            <div className="viewer-toolbar">
              <div className="view-switcher">
                <button
                  className={`toggle-button ${
                    viewMode === "sequence" ? "active" : ""
                  }`}
                  onClick={() => setViewMode("sequence")}
                >
                  逐张翻卡
                </button>
                <button
                  className={`toggle-button ${viewMode === "grid" ? "active" : ""}`}
                  onClick={() => setViewMode("grid")}
                >
                  列表总览
                </button>
              </div>
              <div className="viewer-status">
                {isDeckLoading ? "正在载入 deck.json..." : `当前主题：${resolveTopicTitle()}`}
              </div>
            </div>

            {totalCards === 0 ? (
              <div className="empty-state">
                目前没有可显示的卡片。请先生成卡片，或检查 `deck.json` 是否可读取。
              </div>
            ) : viewMode === "grid" ? (
              <div className="card-grid">
                {visibleCards.map((card, index) => {
                  const topic = deck?.topics.find((item) => item.id === card.topicId);
                  return (
                    <button
                      key={card.id}
                      type="button"
                      className={`mini-card ${
                        currentCardIndex === index ? "active" : ""
                      }`}
                      onClick={() => setCurrentCardIndex(index)}
                    >
                      <div className="mini-card-topic">
                        {topic?.title || "未命名主题"}
                      </div>
                      <div className="mini-card-title">{card.title}</div>
                      <ul className="mini-card-bullets">
                        {card.bullets.map((bullet) => (
                          <li key={`${card.id}-${bullet}`}>{bullet}</li>
                        ))}
                      </ul>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="card-viewer">
                <div className="card-meta">
                  <div className="card-topic">
                    <span className="card-topic-text">{resolveTopicTitle()}</span>
                    <span className="card-counter">
                      第 {currentCardIndex + 1} 张 / 共 {totalCards} 张
                    </span>
                  </div>
                </div>

                <div className="card">
                  <h2 className="card-title">
                    {currentCard?.title || "未命名卡片"}
                  </h2>
                  {currentCard?.bullets?.length ? (
                    <ul className="card-bullets">
                      {currentCard.bullets.map((bullet: string, idx: number) => (
                        <li key={idx}>{bullet}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="card-empty">（此卡片目前没有内容）</p>
                  )}
                </div>

                <div className="controls">
                  <button
                    className="nav-button"
                    onClick={handlePrev}
                    disabled={disablePrev}
                  >
                    ← 上一张
                  </button>
                  <button
                    className="nav-button"
                    onClick={handleNext}
                    disabled={disableNext}
                  >
                    下一张 →
                  </button>
                </div>
              </div>
            )}
          </main>
        </div>
      </div>
    </div>
  );
};

export default App;


