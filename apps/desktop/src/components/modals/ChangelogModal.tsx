import { useEffect } from "react";
import { ArrowUpRight, Sparkles } from "lucide-react";
import { DOWNLOAD_PORTAL_URL } from "../../lib/updater";
import { useUIStore } from "../../stores/uiStore";
import { useUpdateStore } from "../../stores/updateStore";
import { Icon, Spinner } from "../common";
import { Modal } from "./Modal";

export function ChangelogModal() {
  const open = useUIStore((s) => s.open);
  const currentVersion = useUpdateStore((s) => s.currentVersion);
  const changelog = useUpdateStore((s) => s.changelog);
  const loading = useUpdateStore((s) => s.loadingChangelog);
  const refreshChangelog = useUpdateStore((s) => s.refreshChangelog);

  useEffect(() => {
    void refreshChangelog();
  }, [refreshChangelog]);

  return (
    <Modal title="更新日志">
      <div className="modal-scroll changelog-modal">
        <div className="changelog-head">
          <span className="changelog-version-pill">
            <Icon icon={Sparkles} size={12} />当前版本 v{currentVersion}
          </span>
          {loading && <Spinner label="" />}
          <a
            className="link changelog-portal-link"
            href={DOWNLOAD_PORTAL_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            官网下载页<Icon icon={ArrowUpRight} size={12} />
          </a>
        </div>

        <ol className="changelog-list">
          {changelog.releases.map((release) => {
            const isCurrent = release.version === currentVersion;
            const isLatest = release.version === changelog.latest;
            return (
              <li key={release.version} className="changelog-entry">
                <div className="changelog-entry-head">
                  <strong>v{release.version}</strong>
                  {isCurrent && <span className="badge success">当前安装</span>}
                  {!isCurrent && isLatest && <span className="badge">最新版本</span>}
                  <time dateTime={release.date}>{release.date}</time>
                </div>
                <div className="changelog-sections">
                  {release.sections.map((section) => (
                    <div key={section.title} className="changelog-section">
                      <h4>{section.title}</h4>
                      <ul>
                        {section.items.map((item) => (
                          <li key={item}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              </li>
            );
          })}
        </ol>

        <div className="changelog-footer">
          <button type="button" className="button small" onClick={() => open("settings")}>
            返回设置与更新
          </button>
        </div>
      </div>
    </Modal>
  );
}
