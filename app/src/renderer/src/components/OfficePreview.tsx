import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/i18n';
import { attachmentBridge, type AttachmentRef } from '@/lib/attachments';
import { buildTableImageRequest } from '@/lib/tableImage';
import type {
  OfficePreviewData,
  OfficePreviewSection,
  OfficePreviewSheetSection,
} from '../../../shared/attachments/officePreview';
import { isSheetSection, OFFICE_PREVIEW_MAX_ROWS } from '../../../shared/attachments/officePreview';
import type { TableImageRequest, TableImageResult } from '../../../shared/attachments/tableImage';

// 讯息里 Office 附件的预览（S155 / S155b, #110）。
// - 只有 docx / xlsx / pptx 附件、而且桥接有 previewOffice 方法（桌面版）时才出现「预览」按钮。
// - 弹窗走 portal；标题是文件名。
// - docx / pptx 只显示主进程抽取出来的纯文字（docx 一段正文、pptx 每张幻灯片一段，
//   标题是「幻灯片 N」）；不还原版面、样式与图片。
// - xlsx 每张工作表显示成真正的表格：第一行当表头，横向可滚动，单元格不换行、
//   过长截断并用 title 显示完整内容；最多显示前 200 行（含表头行），超过时表格
//   下面多一行「只显示前 200 行」。行列由主进程结构化回传，不在画面拆 CSV。
// - Esc / 点背景 / × 关闭，焦点回到「预览」按钮。
// - 读取中不显示内容；失败只留一行「打不开这个文件」，不加说明句。
// - S169 (#109)：工作表表格上方有「存成图片」「复制图片」两颗按钮，把预览里的表格交给主进程
//   用隐藏窗口画成 PNG 存盘或放进剪贴板；生成中两颗按钮都停用，结果显示在按钮旁边。

type Phase = { kind: 'loading' } | { kind: 'ready'; data: OfficePreviewData } | { kind: 'error' };

type TableAction = 'save' | 'copy';
type TableNotice = 'saved' | 'copied' | 'failed';

function isPreviewSection(value: unknown): value is OfficePreviewSection {
  if (!value || typeof value !== 'object') return false;
  const section = value as { text?: unknown; rows?: unknown };
  if ('rows' in section) {
    return (
      Array.isArray(section.rows) &&
      section.rows.every(
        (row) => Array.isArray(row) && row.every((cell) => typeof cell === 'string'),
      )
    );
  }
  return typeof section.text === 'string';
}

function SheetTable({
  section,
  fileName,
  sheetName,
}: {
  section: OfficePreviewSheetSection;
  fileName: string;
  sheetName: string;
}) {
  const { t } = useI18n();
  const [action, setAction] = useState<TableAction | null>(null);
  const [notice, setNotice] = useState<TableNotice | null>(null);
  const runRef = useRef(0);
  useEffect(
    () => () => {
      // 弹窗关掉后，还在路上的结果不要再改 state。
      runRef.current += 1;
    },
    [],
  );
  const rows = section.rows.slice(0, OFFICE_PREVIEW_MAX_ROWS);
  const more = section.truncated === true || rows.length < section.rows.length;
  if (rows.length === 0) return <p className="office-preview-empty">{t('attach.officeEmpty')}</p>;
  const header = rows[0] ?? [];
  const body = rows.slice(1);

  const run = (kind: TableAction) => {
    if (action !== null) return;
    const bridge = attachmentBridge();
    const invoke: ((request: TableImageRequest) => Promise<TableImageResult>) | undefined =
      kind === 'save' ? bridge?.tableImageSave : bridge?.tableImageCopy;
    if (!bridge || typeof invoke !== 'function') {
      setNotice('failed');
      return;
    }
    const input = { fileName, sheetName, rows, truncated: more };
    const first = buildTableImageRequest(input, '');
    const request =
      more || first.trimmed
        ? buildTableImageRequest(input, t('attach.tableImagePartial', { n: first.keptRows })).request
        : first.request;
    setAction(kind);
    setNotice(null);
    const mine = (runRef.current += 1);
    void Promise.resolve(invoke.call(bridge, request))
      .then((res) => {
        if (runRef.current !== mine) return;
        if (res && typeof res === 'object' && res.ok === true) {
          setNotice(kind === 'save' ? 'saved' : 'copied');
        } else if (res && typeof res === 'object' && res.code === 'CANCELLED') {
          setNotice(null);
        } else {
          setNotice('failed');
        }
      })
      .catch(() => {
        if (runRef.current !== mine) return;
        setNotice('failed');
      })
      .finally(() => {
        if (runRef.current !== mine) return;
        setAction(null);
      });
  };

  return (
    <>
      <div className="office-preview-actions">
        <button
          type="button"
          className="office-preview-btn"
          data-action="table-image-save"
          disabled={action !== null}
          onClick={() => run('save')}
        >
          {action === 'save' ? t('attach.tableImageSaving') : t('attach.tableImageSave')}
        </button>
        <button
          type="button"
          className="office-preview-btn"
          data-action="table-image-copy"
          disabled={action !== null}
          onClick={() => run('copy')}
        >
          {action === 'copy' ? t('attach.tableImageSaving') : t('attach.tableImageCopy')}
        </button>
        {notice !== null ? (
          <span
            className={`office-preview-notice${notice === 'failed' ? ' is-failed' : ''}`}
            role={notice === 'failed' ? 'alert' : 'status'}
          >
            {notice === 'saved'
              ? t('attach.tableImageSaved')
              : notice === 'copied'
                ? t('attach.tableImageCopied')
                : t('attach.tableImageFailed')}
          </span>
        ) : null}
      </div>
      <div className="office-preview-table-wrap">
        <table className="office-preview-table">
          <thead>
            <tr>
              {header.map((cell, column) => (
                <th key={column} scope="col" title={cell}>
                  {cell}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {body.map((row, index) => (
              <tr key={index}>
                {row.map((cell, column) => (
                  <td key={column} title={cell}>
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {more ? (
        <p className="office-preview-truncated">
          {t('attach.officeTruncated', { n: OFFICE_PREVIEW_MAX_ROWS })}
        </p>
      ) : null}
    </>
  );
}

export function AttachmentOfficePreview({ item }: { item: AttachmentRef }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const ticketRef = useRef(0);

  const close = useCallback(() => {
    ticketRef.current += 1;
    setOpen(false);
    buttonRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, close]);

  const start = () => {
    const bridge = attachmentBridge();
    const loader = bridge?.previewOffice?.bind(bridge);
    if (!loader) return;
    const ticket = ticketRef.current + 1;
    ticketRef.current = ticket;
    setPhase({ kind: 'loading' });
    setOpen(true);
    void loader({ id: item.token, ext: item.ext })
      .then((result) => {
        if (ticketRef.current !== ticket) return;
        const data = result.ok ? result.data : null;
        if (
          data &&
          typeof data === 'object' &&
          Array.isArray(data.sections) &&
          data.sections.every(isPreviewSection)
        ) {
          setPhase({ kind: 'ready', data });
        } else {
          setPhase({ kind: 'error' });
        }
      })
      .catch(() => {
        if (ticketRef.current !== ticket) return;
        setPhase({ kind: 'error' });
      });
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="att-chip-preview"
        aria-label={`${t('attach.preview')} ${item.name}`}
        onClick={start}
      >
        {t('attach.preview')}
      </button>
      {open
        ? createPortal(
            <div
              className="html-preview office-preview"
              role="dialog"
              aria-modal="true"
              aria-label={item.name}
              onClick={(e) => {
                if (e.target === e.currentTarget) close();
              }}
            >
              <div className="html-preview-box">
                <div className="html-preview-head">
                  <span className="html-preview-title" title={item.name}>
                    {item.name}
                  </span>
                  <button
                    ref={closeRef}
                    type="button"
                    className="html-preview-close"
                    aria-label={t('common.close')}
                    onClick={close}
                  >
                    ×
                  </button>
                </div>
                <div className="html-preview-body">
                  {phase.kind === 'error' ? (
                    <p className="html-preview-error" role="alert">
                      {t('attach.previewFailed')}
                    </p>
                  ) : phase.kind === 'ready' ? (
                    <div className="office-preview-sections">
                      {phase.data.sections.map((section, index) => {
                        const sheet =
                          typeof section.locator?.sheet === 'string' && section.locator.sheet.length > 0
                            ? section.locator.sheet
                            : null;
                        const slide = typeof section.locator?.slide === 'number' ? section.locator.slide : null;
                        const label = sheet ?? (slide !== null ? t('attach.officeSlide', { n: slide }) : null);
                        return (
                          <section className="office-preview-section" key={`${label ?? 'body'}-${index}`}>
                            {label !== null ? <h4 className="office-preview-label">{label}</h4> : null}
                            {isSheetSection(section) ? (
                              <SheetTable section={section} fileName={item.name} sheetName={sheet ?? ''} />
                            ) : section.text.trim().length > 0 ? (
                              <pre className="office-preview-text">{section.text}</pre>
                            ) : (
                              <p className="office-preview-empty">{t('attach.officeEmpty')}</p>
                            )}
                          </section>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
