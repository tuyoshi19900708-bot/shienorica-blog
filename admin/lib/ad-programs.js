// 広告・PR表示の提携先一覧（管理画面用）
// 公開サイトの content/ad-programs.json と同じ内容にすること（自動テストで一致を確認している）。
// 管理画面は公開サイトとは別のプロジェクトとして動くため、実行時に content/ を読まずにここへ写している。
export const AD_PROGRAMS = {
  amazon: {
    name: 'Amazonアソシエイト',
    linkPatterns: [
      '^https?://(www\\.)?amzn\\.(to|asia)/',
      '^https?://(www\\.)?amazon\\.co\\.jp/.*[?&]tag=',
    ],
  },
};

export const AD_KINDS = ['affiliate', 'sponsored'];

/** 管理画面に渡す一覧（表示名とリンク判定パターン） */
export function adProgramList() {
  return Object.keys(AD_PROGRAMS).map((id) => ({ id, name: AD_PROGRAMS[id].name, linkPatterns: AD_PROGRAMS[id].linkPatterns.slice() }));
}

const MD_LINK_RE = /(^|[^!])\[[^\]]+\]\(([^)\s]+)\)/g;

/** 本文のリンクから、アフィリエイトリンクに該当する提携先 ID を返す（コード部分は対象外。build.py と同じ基準） */
export function detectAdPrograms(markdown) {
  const text = String(markdown || '').replace(/\r\n?/g, '\n')
    .replace(/^```.*?^```[^\n]*$/gms, '')
    .replace(/`[^`]+`/g, '');
  const found = new Set();
  for (const m of text.matchAll(MD_LINK_RE)) {
    for (const [id, prog] of Object.entries(AD_PROGRAMS)) {
      if (prog.linkPatterns.some((p) => new RegExp(p, 'i').test(m[2]))) found.add(id);
    }
  }
  return found;
}
