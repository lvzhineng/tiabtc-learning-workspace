import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Search, Tags, Trash2, X } from 'lucide-react';
import { confirmDialog } from '@/ui/feedback/confirm';
import { toast } from '@/ui/feedback/toast';
import { readLocalUiState, storedString, writeLocalUiState } from '@/ui/persistence/local-ui-state';

export interface GenericReviewTag {
  id: number;
  name: string;
  color: string;
}

const MAX_ITEM_TAGS = 20;
const sameIds = (left: number[], right: number[]) => left.join(',') === right.join(',');

interface Props {
  storageKey: string;
  entityKey: string;
  selectedTagIds: number[];
  tags: GenericReviewTag[];
  /** Optional list of tag IDs sorted by recent/frequent usage for quick suggestions. */
  suggestedTagIds?: number[];
  onSaveTagMap: (tagIds: number[]) => Promise<unknown>;
  onCreateTag: (name: string) => Promise<GenericReviewTag>;
  onDeleteTag: (tagId: number) => Promise<unknown>;
  onSelectionChange: (tagIds: number[]) => void;
  onTagsCreated: (tag: GenericReviewTag) => void;
  onTagDeleted: (tagId: number) => void;
}

export function ReviewTagEditor({
  storageKey,
  entityKey,
  selectedTagIds,
  tags,
  suggestedTagIds = [],
  onSaveTagMap,
  onCreateTag,
  onDeleteTag,
  onSelectionChange,
  onTagsCreated,
  onTagDeleted,
}: Props) {
  const [selectedIds, setSelectedIds] = useState(selectedTagIds);
  const [search, setSearch] = useState(() =>
    storedString(readLocalUiState(storageKey).search, '', undefined, 80)
  );
  const [tagName, setTagName] = useState('');
  const [saving, setSaving] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [managing, setManaging] = useState(false);

  const desiredIdsRef = useRef(selectedTagIds);
  const confirmedIdsRef = useRef(selectedTagIds);
  const saveLoopRef = useRef(false);
  const mutationRef = useRef(false);
  const mountedRef = useRef(true);
  const entityKeyRef = useRef(entityKey);
  entityKeyRef.current = entityKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (saveLoopRef.current || mutationRef.current) return;
    desiredIdsRef.current = selectedTagIds;
    confirmedIdsRef.current = selectedTagIds;
    setSelectedIds(selectedTagIds);
  }, [entityKey, selectedTagIds]);

  useEffect(() => {
    writeLocalUiState(storageKey, { search });
  }, [search, storageKey]);

  const flushSelection = async () => {
    if (saveLoopRef.current) return;
    saveLoopRef.current = true;
    setSaving(true);
    try {
      while (!sameIds(desiredIdsRef.current, confirmedIdsRef.current)) {
        const keyAtStart = entityKeyRef.current;
        const nextIds = [...desiredIdsRef.current];
        try {
          await onSaveTagMap(nextIds);
          if (entityKeyRef.current !== keyAtStart) break;
          confirmedIdsRef.current = nextIds;
          onSelectionChange(nextIds);
        } catch (cause) {
          if (entityKeyRef.current === keyAtStart && mountedRef.current) {
            desiredIdsRef.current = confirmedIdsRef.current;
            setSelectedIds(confirmedIdsRef.current);
          }
          toast.error(cause instanceof Error ? cause.message : '标签保存失败');
          break;
        }
      }
    } finally {
      saveLoopRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  const queueSelection = (nextIds: number[]) => {
    if (mutationRef.current) return;
    if (nextIds.length > MAX_ITEM_TAGS) {
      toast.warning(`单笔最多选择 ${MAX_ITEM_TAGS} 个标签`);
      return;
    }
    desiredIdsRef.current = nextIds;
    setSelectedIds(nextIds);
    void flushSelection();
  };

  const toggleTag = (tagId: number) => {
    const current = desiredIdsRef.current;
    queueSelection(
      current.includes(tagId) ? current.filter((id) => id !== tagId) : [...current, tagId]
    );
  };

  const handleCreate = async (rawName = tagName) => {
    const name = rawName.trim();
    if (!name || mutationRef.current) return;
    const existing = tags.find((tag) => tag.name.toLowerCase() === name.toLowerCase());
    if (existing) {
      if (!desiredIdsRef.current.includes(existing.id)) toggleTag(existing.id);
      setTagName('');
      return;
    }
    if (desiredIdsRef.current.length >= MAX_ITEM_TAGS) {
      toast.warning(`单笔最多选择 ${MAX_ITEM_TAGS} 个标签`);
      return;
    }
    mutationRef.current = true;
    setMutating(true);
    try {
      const created = await onCreateTag(name);
      onTagsCreated(created);
      const nextIds = desiredIdsRef.current.includes(created.id)
        ? desiredIdsRef.current
        : [...desiredIdsRef.current, created.id];
      await onSaveTagMap(nextIds);
      desiredIdsRef.current = nextIds;
      confirmedIdsRef.current = nextIds;
      setSelectedIds(nextIds);
      onSelectionChange(nextIds);
      setTagName('');
      toast.success(`已添加标签 "${created.name}"`);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '创建标签失败');
    } finally {
      mutationRef.current = false;
      if (mountedRef.current) setMutating(false);
    }
  };

  const handleDelete = async (tag: GenericReviewTag) => {
    if (mutationRef.current) return;
    const confirmed = await confirmDialog({
      title: '删除标签',
      message: `确定永久删除标签 "${tag.name}" 吗？这会从所有已关联记录中移除它。`,
      confirmText: '确认删除',
      cancelText: '取消',
      isDanger: true,
    });
    if (!confirmed) return;
    mutationRef.current = true;
    setMutating(true);
    try {
      await onDeleteTag(tag.id);
      const nextIds = desiredIdsRef.current.filter((id) => id !== tag.id);
      desiredIdsRef.current = nextIds;
      confirmedIdsRef.current = nextIds;
      setSelectedIds(nextIds);
      onTagDeleted(tag.id);
      toast.success(`已删除标签 "${tag.name}"`);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '删除标签失败');
    } finally {
      mutationRef.current = false;
      if (mountedRef.current) setMutating(false);
    }
  };

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const tagById = useMemo(() => new Map(tags.map((tag) => [tag.id, tag])), [tags]);
  const selectedTags = useMemo(
    () =>
      selectedIds
        .map((id) => tagById.get(id))
        .filter((tag): tag is GenericReviewTag => Boolean(tag)),
    [selectedIds, tagById]
  );

  const keyword = search.trim().toLowerCase();
  const filteredTags = useMemo(() => {
    const rank = new Map(suggestedTagIds.map((id, index) => [id, index]));
    return tags
      .filter((tag) => !keyword || tag.name.toLowerCase().includes(keyword))
      .sort((a, b) => {
        const aSel = selectedSet.has(a.id) ? 0 : 1;
        const bSel = selectedSet.has(b.id) ? 0 : 1;
        if (aSel !== bSel) return aSel - bSel;
        const aRank = rank.get(a.id) ?? 9999;
        const bRank = rank.get(b.id) ?? 9999;
        if (aRank !== bRank) return aRank - bRank;
        return a.name.localeCompare(b.name, 'zh-CN');
      });
  }, [keyword, selectedSet, suggestedTagIds, tags]);

  return (
    <div className="posrev-tags">
      <div className="posrev-tags-head">
        <span>
          <Tags size={13} /> 标签 ({selectedTags.length}/{MAX_ITEM_TAGS})
          {saving ? ' · 保存中' : ''}
        </span>
        <div className="posrev-tags-actions">
          {selectedTags.length > 0 && (
            <button
              type="button"
              className="posrev-tag-action-btn"
              disabled={mutating}
              onClick={() => queueSelection([])}
            >
              清空
            </button>
          )}
          {tags.length > 0 && (
            <button
              type="button"
              className={`posrev-tag-action-btn ${managing ? 'active' : ''}`}
              disabled={mutating}
              onClick={() => setManaging((v) => !v)}
            >
              {managing ? '完成管理' : '管理'}
            </button>
          )}
        </div>
      </div>

      {tags.length > 6 && (
        <label className="posrev-tag-search">
          <Search size={12} />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索已有标签..."
          />
          {search && (
            <button type="button" onClick={() => setSearch('')} aria-label="清除标签搜索">
              <X size={11} />
            </button>
          )}
        </label>
      )}

      <div className="posrev-tag-list">
        {filteredTags.map((tag) => {
          const active = selectedSet.has(tag.id);
          return (
            <div
              key={tag.id}
              className={`posrev-tag-item ${active ? 'active' : ''}`}
              style={{ borderColor: tag.color }}
            >
              <button
                type="button"
                className="posrev-tag-select-btn"
                disabled={mutating}
                onClick={() => toggleTag(tag.id)}
              >
                {active && <Check size={10} />}
                {tag.name}
              </button>
              {managing && (
                <button
                  type="button"
                  className="posrev-tag-delete-btn"
                  disabled={mutating}
                  title={`删除标签 "${tag.name}"`}
                  onClick={() => void handleDelete(tag)}
                >
                  <Trash2 size={10} />
                </button>
              )}
            </div>
          );
        })}
      </div>

      <div className="posrev-tag-create">
        <input
          value={tagName}
          onChange={(e) => setTagName(e.target.value)}
          disabled={mutating}
          placeholder="新建标签（回车直接添加并选中）"
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void handleCreate();
            }
          }}
        />
        <button type="button" disabled={mutating} onClick={() => void handleCreate()}>
          添加
        </button>
      </div>
    </div>
  );
}
