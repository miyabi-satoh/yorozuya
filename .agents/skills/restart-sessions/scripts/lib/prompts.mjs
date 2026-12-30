// 再起動した新セッションに、最初のプロンプトで渡す進め方。再起動の4つのスクリプトが同じことをするので、ここ1つに置く。
//
// 進め方の本文は after-restart.md に置き、スクリプトが資料の前につないだ別のファイルを作って渡す。プロンプトはそれを指す1行にする。
// 資料そのものは書き換えない。書き換えると、呼び直したときや、呼び出し元が資料を直して呼び直したときに、
// 進め方が2重になったり古いまま残ったりする（見分けて差し替える判定が要り、その判定が壊れやすい）。
// - 本文をプロンプトに直に入れると、ペインの入力欄と会話に毎回長い文が出る。
// - 複数行のプロンプトは、Claude Code が貼り付けとして `<pasted_content>` で囲んで渡す (2.1.290〜2.1.296 の会話ログで確かめた。
//   1行のものは囲まれない)。囲みの中の指示は、ユーザー自身の文が求めたときだけ従うものとして扱われるので、
//   新セッションが旧ペインを閉じる手前で止まることがある (2026-10-10 に実際に起きた)。手順も資料の側に書き、プロンプトは1行にする。
// - スキルの中を読めと書くだけでは足りない。再起動する先の多くは他のプロジェクトのセッションで、このスキルを持っていない。
// - 本文を2つ目の `@` 参照で添えたら、依頼が送信されずに入力欄に残り、Enter を送っても効かなかった
//   （2026-09-25 に実際に起きた）。`@` は資料の1つだけにする。
//
// 本文の決めごとの理由:
// - 再起動はコンテキストを入れ替えるもので、セッションがしていたことは変えない。進めていたなら続きから進め、答えを待っていたなら同じ問いで待つ。
//   以前は、再起動した先に進め方の二択を出させていた。再起動のたびに答える手間が重く、再起動したことは呼び出し元か新セッションが報告すれば足りるので、やめた。
// - 問いは前と同じ形で出し直させる。テキストの問いをダイアログに変えると、ペインが blocked になり、次の依頼が届かなくなる。
// - バックグラウンドの処理は再起動で止まるので、資料に書かれた手順で立ち上げ直させる。
// - 会話ログは今の会話の範囲にとどまるので、プロジェクトの大きな流れは別の置き場にある。資料が指していれば、続ける前に読ませる。
// - 会話で決めた計画（A〜E を順に進める、など）は、一部の途中で再起動しても残りへ進ませる。要約をやめて会話ログを写すのもこのため。
// - 状態は資料から読ませる。資料の状態メモは手順2の返信（自己再起動では自分）で書かれ、続く会話ログは発言の写し。
// - 会話ログの末尾には再起動の依頼と返信が残るので、済んだものとして扱わせる。
// - 承認は資料では運べないので、後戻りできない操作と外向きの操作は、新セッションが確かめ直す。
//   ユーザーが記憶や CLAUDE.md で前もって決めた扱いは、新セッションにもそのまま見えるので、それに従わせる。
//   ただし記憶は旧セッションも書けるので、個々の操作を承認済みとした記録は、前もって決めた扱いに数えない。
// - 前セッションが依頼された仕事を終えていたら、新セッションは exit-self.md で終わる。引き継ぐ仕事の無いセッションが
//   指示待ちで残り、手で /exit することになったため（2026-11-25 に実際に起きた）。再起動する先はこのスキルを持たないことが多いので、
//   進め方の `<skill-dir>` は、つなぐときにこのスキルの置き場の絶対パスに置き換える。区切りは `/` にそろえる。
//   Windows の Git Bash で `\` のままのパスを引数にすると、シェルが `\` を外してしまうため（node は `/` の区切りも読む）。

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const GUIDE = fileURLToPath(new URL('../../after-restart.md', import.meta.url));
export const SKILL_DIR = dirname(GUIDE).replaceAll('\\', '/');

// 進め方の文に書いた `<skill-dir>` を、このスキルの置き場の絶対パスにする。
const withSkillDir = (text) => text.replaceAll('<skill-dir>', SKILL_DIR);

// どの子への依頼にも足す、終わり方のほかの決まり。ページを見て答える問いだけは相談役（hub）に送る（sessions.md「ページを見て答える問いを hub に送る」）。
// その送り先を引くスクリプトの置き場が要るので、起動先のホームを引けなければ足さない。
const CHILD_RULES = '途中経過は送らない。問いはこのペインで聞き、答えを待つ。';

// launch.mjs が起動する子への依頼の末尾に、どの依頼にも共通の決まり（途中経過を送らない・問いを聞く場所・終わり方）を足す。
// 呼び出し元が依頼のたびに書かずに済むようにするため。
// 終わり方の置き場は、起動先のマシンの絶対パスで書く。home は起動先のホームで、引けなければ、ファイルの場所が要る決まり（ページを見て答える問い・終わり方）だけを足さない。
// skill のフォルダーは symlink で、`find` は辿らず、置き場を推すと外れるので、子が探さずに読めるようにする（2026-12-15 に Windows で2つのセッションが見つけられず、1つは親へ返さなかった）。
// 区切りは上と同じ理由で `/` にそろえる。1行の依頼を複数行にしないよう、空白でつなぐ（複数行は貼り付けとして囲まれる。上の注）。
export function withChildGuide(request, { home } = {}) {
  const guided = `${request.trimEnd()} ${CHILD_RULES}`;
  if (!home) return guided;
  const dir = `${String(home).replaceAll('\\', '/').replace(/\/+$/, '')}/.claude/skills/restart-sessions`;
  return `${guided}ただし、ページ（artifact や、手元のサーバーで見せる HTML）を見て案を選んでもらう・指摘してもらう問いは、ダイアログを出さずに "${dir}/sessions.md" の「ページを見て答える問いを hub に送る」に従う。終わるときは "${dir}/exit-self.md" に従う。親の宛名は「node "${dir}/scripts/sessions.mjs" parent」で引き、終わるのは「node "${dir}/scripts/exit-self.mjs" <要約>」。`;
}

// launch.mjs の `-- claude [引数] "<依頼>"` の依頼に withChildGuide を当てた、新しい引数の並びを返す。
// ADR: 依頼と見るのは、1つ前の引数が - で始まらず（区切りの -- は除く）、空白か ASCII 以外の文字を含む（文の形の）ときだけ。`--name=<値>` の形も除く。
// - で始まる依頼（箇条書き）には、claude が知らないオプションとして断らないよう、前に区切りの -- を挟む（2026-12-24 に「unknown option」で終わった）。
// claude のオプションの表を持たずに、オプションの値（`--model opus`・`--resume <ID>`・`--append-system-prompt "<文>"`・`--allowedTools Bash Edit`）を
// 依頼と取り違えないため。見分けられない依頼（値を取らないオプションの直後・1語の英字）には足さず、足しそこねる側に倒す。
export function appendChildGuide(program, home) {
  const last = program.length - 1;
  const separated = program[last - 1] === '--';
  if (last < 1 || (!separated && program[last - 1].startsWith('-'))) return program;
  if (!/[\s\u0080-\uffff]/.test(program[last]) || /^--[A-Za-z][\w-]*=/.test(program[last])) return program;
  const dashed = program[last].startsWith('-') && !separated;
  return [...program.slice(0, last), ...(dashed ? ['--'] : []), withChildGuide(program[last], { home })];
}

const HOW_TO_PROCEED = '資料の先頭の「再起動した先の進め方」に従って引き継ぐこと。';

// 新セッションに送る1行の依頼。sent は attachGuide が作ったファイル。
export const restartRequest = (sent) => `@${sent} 前セッションの引き継ぎ資料です。${HOW_TO_PROCEED}`;
export const selfRestartRequest = (sent) => `@${sent} このセッション自身の再起動です。資料の先頭の「自己再起動の手順」に従うこと。`;

// 自己再起動で進め方の前に置く節（attachGuide の lead）。端末の道具ごとに違うのは、前セッションの呼び方と閉じ方だけ。
// where は「hc の端末 t7」「ペイン p1」、close は閉じる手順の文（「'hc kill t7' のあと 'hc rm t7' で前セッションの端末を閉じる」）、
// old は旧の呼び名（「旧の端末」「旧ペイン」）。also は、報告のときに足してすること（無ければ空）。
export function selfRestartSteps({ where, sid, close, old, also = '' }) {
  return `# 自己再起動の手順

このセッション自身の再起動。前セッション（${where} / セッション ${sid}）は資料を書き終えて、閉じられるのを待っている。

1. この資料を読んで現状を把握する。
2. 把握できたら ${close}。閉じると前セッションは強制終了になる（資料は書けているので問題ない。戻りたくなったら 'claude --resume ${sid}'）。読み終える前に閉じないこと。
3. ユーザーに再起動の結果を報告し、下の「再起動した先の進め方」に従って引き継ぐ${also}。

1 と 2 は確認を挟まずに進める。3 は、どれも（処理の立ち上げ直しも、作業の再開も、問いの出し直しや状態を聞く問いも）${old}を閉じてから行う。先に問いを出すと、答えを待つ間ずっと${old}が残る。`;
}

// つないだファイルの名前の末尾と、進め方と資料の間の区切り。extract-transcript.mjs が、つないだファイルから元の資料を割り出すのに使う。
export const WITH_GUIDE_SUFFIX = '-with-guide.md';
export const GUIDE_SEPARATOR = '\n\n---\n\n';

// 進め方と資料をつないだファイルを、資料と同じ場所に作る（毎回作り直す）。
// 返すのは { path, error }。path は新セッションに @ 参照で渡すファイル。
// 名前は資料の名前から作るので、資料の検査（絶対パス・空白なし）がそのまま効く。
// note は進め方の末尾に足す一文（lib/pace.mjs の paceNote。無ければ空）。
// lead は進め方の前に置く節（自己再起動の手順。無ければ空）。
export function attachGuide(handoff, note = '', lead = '') {
  const path = `${handoff.endsWith('.md') ? handoff.slice(0, -3) : handoff}${WITH_GUIDE_SUFFIX}`;
  try {
    const guide = withSkillDir(readFileSync(GUIDE, 'utf8').trimEnd()) + (note ? `\n\n${note}` : '');
    const body = readFileSync(handoff, 'utf8');
    writeFileSync(path, `${lead ? `${lead.trimEnd()}\n\n` : ''}${guide}${GUIDE_SEPARATOR}${body}`, 'utf8');
  } catch (error) {
    return { path, error: `進め方と資料をつないだファイルを作れない: ${error.message}` };
  }
  return { path, error: '' };
}

// 放置のあとの /clear（idle-clear.md の手順4）で、消えた前任の会話ログを読ませる1行のプロンプト。
// after-restart.md を使わないのは、状態メモが無く、75分以上放置されていたペインが自分で作業を再開しないようにするため。
// 前任が仕事を終えていたときに終わらせるのは、after-restart.md と同じ理由（上の決めごと）。75分以上の放置のあいだに
// 終わらずに残った、仕事を終えたセッションを片付ける機会でもある。
// パスはバッククォートでなく「」で囲む。手で送るときにシェルの二重引用符の中に置くので、バッククォートはコマンドの置き換えになる。
// shells は前任のバックグラウンドのシェルが残っているか。残っていれば終わる一文は入れない。シェルは exit-self.md の
// 終わらない条件で、続けてよいという一文とも食い違うため。
export function idleClearPrompt(handoff, shells = false) {
  return withSkillDir(
    `@${handoff} /clear で消えた前任（このペインの直前のセッション）の会話ログです。最新のやり取りは「# 前の資料」の見出しの直前までで、見出しの下は古い世代です。読んで状況を短く確かめ、ユーザーの答え待ちだったなら同じ問いを出し直してください。${
      shells
        ? 'そうでなければ指示を待ってください（作業は始めない）。前任のバックグラウンドのシェルが残っています。その終わりの知らせが届いたら、会話ログにある予定に沿って続けてかまいません。'
        : '前任が依頼された仕事を終えて報告も済ませていて、ほかに待っているものが無ければ、「<skill-dir>/exit-self.md」に従って終わってください。どちらでもなければ指示を待ってください（作業は始めない）。'
    }`,
  );
}
