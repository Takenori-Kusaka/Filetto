// 同梱の画面の全体。タブと、タブが分け合うもの(操作・切り取った項目・フォルダーの木・知らせ)を持つ
import { Button, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, FluentProvider, Tab, TabList, webDarkTheme, webLightTheme } from '@fluentui/react-components';
import { AddRegular, DismissRegular } from '@fluentui/react-icons';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import type { FileEntry } from '@filetto/core';
import type { Answer, Outcome } from './actions';
import { BASE, loadFolders, operations, readiness, trash } from './client';
import type { Folder } from './client';
import { FolderIcon } from './icons';
import { ROOT_NAME } from './names';
import { Workspace } from './Workspace';
import type { Clip, Place, Shared } from './Workspace';

const DARK = window.matchMedia('(prefers-color-scheme: dark)');
const watchDark = (listener: () => void): (() => void) => {
  DARK.addEventListener('change', listener);
  return () => DARK.removeEventListener('change', listener);
};

interface OpenTab {
  readonly id: number;
  /** 開いたときの場所 */
  readonly start: Place;
  readonly place: Place;
  readonly title: string;
}
const ROOT: Place = { at: 'folder', path: '' };
const tabAt = (id: number, place: Place): OpenTab => ({ id, start: place, place, title: ROOT_NAME });

/** 再読み込みの後に戻すための覚え書き。ブラウザのタブごとに分かれ、閉じると消える */
const MEMORY = `filetto:${BASE}:tabs`;
const isPlace = (value: unknown): value is Place => {
  const { at, path, words } = (value ?? {}) as Record<string, unknown>;
  return at === 'trash' || (at === 'folder' && typeof path === 'string') || (at === 'search' && typeof words === 'string');
};
function remembered(): { readonly tabs: readonly OpenTab[]; readonly current: number } {
  try {
    const { places, current } = JSON.parse(sessionStorage.getItem(MEMORY) ?? '') as { places: unknown[]; current: number };
    const tabs = places.filter(isPlace).map((place, id) => tabAt(id, place));
    if (tabs.length > 0) return { tabs, current: tabs[current]?.id ?? 0 };
  } catch {
    // 覚えていないか、読めないときは、初めの状態から始める
  }
  return { tabs: [tabAt(0, ROOT)], current: 0 };
}

export function App(): ReactNode {
  const isDark = useSyncExternalStore(watchDark, () => DARK.matches);
  const [tabs, setTabs] = useState(() => remembered().tabs);
  const [current, setCurrent] = useState(() => remembered().current);
  useEffect(() => {
    try {
      sessionStorage.setItem(MEMORY, JSON.stringify({ places: tabs.map((tab) => tab.place), current: tabs.findIndex((tab) => tab.id === current) }));
    } catch {
      // 保存を禁じたブラウザでは、覚えない
    }
  }, [tabs, current]);
  const [folders, setFolders] = useState<Folder>({ path: '', name: '', folders: [] });
  const [clip, setClip] = useState<Clip | null>(null);
  const [{ notice, problem }, setNews] = useState({ notice: '', problem: '' });
  const [version, setVersion] = useState(0);
  const [question, setQuestion] = useState<{ readonly names: readonly string[]; readonly answer: (answer: Answer) => void } | null>(null);

  const say = useCallback((text: string, trouble = ''): void => setNews({ notice: text, problem: trouble }), []);
  const canPrepare = useRef(false);
  const askReadiness = useCallback((): void => {
    if (canPrepare.current) void readiness.refresh();
  }, []);
  // 文書を読み取らない構成のサーバーは、ファイルに readiness を付けない。そのときは準備の状態を聞かない
  const onListed = useCallback((entries: readonly FileEntry[]): void => {
    const files = entries.filter((entry) => entry.kind === 'file');
    canPrepare.current ||= files.length === 0 || files.some((entry) => entry.readiness !== undefined);
    askReadiness();
  }, [askReadiness]);
  const readAround = useCallback((): void => {
    void loadFolders().then(setFolders);
    void trash.load();
    askReadiness();
  }, [askReadiness]);
  useEffect(() => {
    readAround();
    // ほかのアプリが置いたファイルには、この画面へ戻ったときに気付く
    window.addEventListener('focus', askReadiness);
    return () => {
      window.removeEventListener('focus', askReadiness);
      readiness.stop();
    };
  }, [readAround, askReadiness]);
  const reload = useCallback((): void => {
    readAround();
    setVersion((now) => now + 1);
  }, [readAround]);
  const perform = useCallback(async (run: () => Promise<Outcome>): Promise<Outcome | null> => {
    if (operations.getState().running) return null;
    say('');
    const outcome = await run();
    say(outcome.message, outcome.problem);
    reload();
    return outcome;
  }, [say, reload]);
  const ask = useCallback((names: readonly string[]): Promise<Answer> => new Promise((resolve) => setQuestion({ names, answer: (answer) => { setQuestion(null); resolve(answer); } })), []);
  const shared: Shared = { folders, clip, setClip, notice, problem, say, perform, ask, version, reload, onListed };

  const openTab = (path: string): void => {
    const id = Math.max(...tabs.map((tab) => tab.id)) + 1;
    setTabs([...tabs, tabAt(id, { at: 'folder', path })]);
    setCurrent(id);
    say('');
  };
  const closeTab = (): void => {
    const at = tabs.findIndex((tab) => tab.id === current);
    const rest = tabs.filter((tab) => tab.id !== current);
    setTabs(rest);
    setCurrent((rest[at] ?? rest[at - 1] ?? tabs[0])?.id ?? 0);
  };
  const answerButton = (label: string, answer: Answer, isMain = false): ReactNode => <Button appearance={isMain ? 'primary' : 'secondary'} onClick={() => question?.answer(answer)}>{label}</Button>;

  return (
    <FluentProvider theme={isDark ? webDarkTheme : webLightTheme}>
      {/* FluentProvider のクラスはメニューとダイアログの入れ物にも写るので、寸法は内側の要素に付ける */}
      <div className="explorer">
        <div className="tabs">
          <TabList aria-label="タブ" size="small" selectedValue={current} onTabSelect={(_event, data) => setCurrent(data.value as number)}>
            {tabs.map((tab) => <Tab key={tab.id} value={tab.id} icon={<FolderIcon />} title={tab.title}>{tab.title}</Tab>)}
          </TabList>
          <Button appearance="subtle" size="small" aria-label="タブを閉じる" title="タブを閉じる" icon={<DismissRegular />} disabled={tabs.length === 1} onClick={closeTab} />
          <Button appearance="subtle" size="small" aria-label="新しいタブ" title="新しいタブ" icon={<AddRegular />} onClick={() => openTab('')} />
        </div>
        {tabs.map((tab) => (
          <Workspace key={tab.id} active={tab.id === current} start={tab.start} shared={shared} onOpenTab={openTab} onPlace={(place, title) => setTabs((now) => now.map((item) => (item.id === tab.id ? { ...item, place, title } : item)))} />
        ))}
      </div>
      <Dialog open={question !== null} onOpenChange={(_event, data) => { if (!data.open) question?.answer('cancel'); }}>
        <DialogSurface>
          <DialogBody>
            <DialogTitle>同じ名前の項目があります</DialogTitle>
            <DialogContent>
              <p>行き先に、同じ名前の項目が {question?.names.length} 個あります。置き換えられる項目は、ごみ箱へ入ります。</p>
              <ul className="same-names">{question?.names.map((name) => <li key={name}>{name}</li>)}</ul>
            </DialogContent>
            <DialogActions fluid>
              {answerButton('置き換える', 'replace', true)}
              {answerButton('スキップ', 'skip')}
              {answerButton('両方とも残す', 'both')}
              {answerButton('キャンセル', 'cancel')}
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </FluentProvider>
  );
}
