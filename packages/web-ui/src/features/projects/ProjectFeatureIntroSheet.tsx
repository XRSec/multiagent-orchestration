/**
 * Purpose: Cindy-style 1-time 3-benefit ProjectFeatureIntroSheet and state hook for first-time desktop project creation.
 * Context: Shown inside ProjectEditorDialog when projects.length === 0 on desktop (> 640px) and localStorage seen flag !== '1'.
 * Exports/Usage: Export ProjectFeatureIntroSheet, useProjectFeatureIntroState, PROJECT_INTRO_BENEFITS, ProjectFeatureIntroSheetProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./projectOwnershipHelpers.ts, ./projects.css.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { FolderOpen, GitBranch, Sparkles, X } from 'lucide-react';
import { Button } from '../../components/ui/index.ts';
import {
  markProjectFeatureIntroSeen,
  shouldShowProjectFeatureIntro,
  type StorageLike,
} from './projectOwnershipHelpers.ts';
import './projects.css';

export interface ProjectIntroBenefitItem {
  readonly id: 'local-files' | 'shared-context' | 'worktree-isolation';
  readonly title: string;
  readonly description: string;
}

export const PROJECT_INTRO_BENEFITS: readonly ProjectIntroBenefitItem[] = [
  {
    id: 'local-files',
    title: '成果都是你的本地文件',
    description: '所有产出与代码都保存在你的本地目录，随时可控可迁移。',
  },
  {
    id: 'shared-context',
    title: '新对话不用反复交代背景',
    description: '一次配置项目说明与共享目录，所有对话自动继承上下文。',
  },
  {
    id: 'worktree-isolation',
    title: '多条分支并行互不污染',
    description: '为复杂任务开启独立 Worktree 副本，多任务并行互不干扰。',
  },
];

export interface ProjectFeatureIntroSheetProps {
  readonly onContinue: () => void;
  readonly onDismiss: () => void;
  readonly showFooter?: boolean;
}

export interface UseProjectFeatureIntroStateInput {
  readonly open: boolean;
  readonly mode: 'create' | 'edit';
  readonly isMobile: boolean;
  readonly loaded: boolean;
  readonly error: string | null;
  readonly projectCount: number;
  readonly onClose: () => void;
  readonly storage?: StorageLike | null;
}

export interface UseProjectFeatureIntroStateResult {
  readonly showingIntro: boolean;
  readonly advanceToForm: () => void;
  readonly dismissIntro: () => void;
}

function renderBenefitIcon(id: ProjectIntroBenefitItem['id']): ReactNode {
  if (id === 'local-files') return <FolderOpen size={16} aria-hidden="true" />;
  if (id === 'shared-context') return <Sparkles size={16} aria-hidden="true" />;
  return <GitBranch size={16} aria-hidden="true" />;
}

export function useProjectFeatureIntroState(
  input: UseProjectFeatureIntroStateInput,
): UseProjectFeatureIntroStateResult {
  const { open, mode, isMobile, loaded, error, projectCount, onClose, storage } = input;
  const computeInitial = (): boolean =>
    open && mode === 'create' && shouldShowProjectFeatureIntro({ isMobile, loaded, error, projectCount, storage });

  const [showingIntro, setShowingIntro] = useState<boolean>(computeInitial);
  const evaluatedOpenRef = useRef<boolean>(false);

  useEffect(() => {
    if (!open || mode !== 'create') {
      evaluatedOpenRef.current = false;
      setShowingIntro(false);
      return;
    }
    if (evaluatedOpenRef.current || !loaded) return;
    evaluatedOpenRef.current = true;
    const eligible = shouldShowProjectFeatureIntro({ isMobile, loaded, error, projectCount, storage });
    setShowingIntro(eligible);
    if (eligible) {
      markProjectFeatureIntroSeen(storage);
    }
  }, [open, mode, isMobile, loaded, error, projectCount, storage]);

  const advanceToForm = useCallback(() => {
    markProjectFeatureIntroSeen(storage);
    setShowingIntro(false);
  }, [storage]);

  const dismissIntro = useCallback(() => {
    markProjectFeatureIntroSeen(storage);
    setShowingIntro(false);
    onClose();
  }, [onClose, storage]);

  return { showingIntro, advanceToForm, dismissIntro };
}

export function ProjectFeatureIntroSheet({
  onContinue,
  onDismiss,
  showFooter = true,
}: ProjectFeatureIntroSheetProps) {
  return (
    <div className="mbot-project-intro" data-testid="project-feature-intro-sheet">
      <div className="mbot-project-intro__head">
        <p className="mbot-project-intro__lead">
          将本地代码目录、项目背景说明与独立分支集中管理，让每一次协作更轻盈。
        </p>
        <button
          type="button"
          className="mbot-project-intro__close"
          aria-label="关闭项目介绍"
          data-testid="project-intro-close-btn"
          onClick={onDismiss}
        >
          <X size={15} aria-hidden="true" />
        </button>
      </div>
      <div className="mbot-project-intro__cards">
        {PROJECT_INTRO_BENEFITS.map((item) => (
          <div key={item.id} className="mbot-project-intro__card" data-testid={`project-intro-card-${item.id}`}>
            <span className="mbot-project-intro__icon" aria-hidden="true">
              {renderBenefitIcon(item.id)}
            </span>
            <div className="mbot-project-intro__copy">
              <div className="mbot-project-intro__title">{item.title}</div>
              <div className="mbot-project-intro__desc">{item.description}</div>
            </div>
          </div>
        ))}
      </div>
      {showFooter ? (
        <div className="mbot-project-intro__footer">
          <Button variant="ghost" size="sm" onClick={onDismiss}>取消</Button>
          <Button variant="cta" size="sm" data-testid="project-intro-continue-btn" onClick={onContinue}>
            继续新建项目
          </Button>
        </div>
      ) : null}
    </div>
  );
}
