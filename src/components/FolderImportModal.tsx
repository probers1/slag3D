import React, { useState, useRef } from 'react';
import { X, Upload, Folder, FileCode, FileText, CheckCircle, AlertCircle } from 'lucide-react';
import { ErrorBoundary } from './ErrorBoundary';
import { CollectionItem, TagItem } from '../types';
import { TagInput } from './TagInput';
import { apiFetch } from '../utils/api';

const MAX_IMPORT_FILES = 100;
const IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp'];

interface FolderImportModalProps {
  collections: CollectionItem[];
  availableTags: TagItem[];
  onClose: () => void;
  onImportSuccess: () => void;
}

type SelectedFile = { file: File; relativePath: string };

export const FolderImportModal: React.FC<FolderImportModalProps> = ({
  collections,
  availableTags,
  onClose,
  onImportSuccess,
}) => {
  const [selectedFiles, setSelectedFiles] = useState<SelectedFile[]>([]);
  const [collectionId, setCollectionId] = useState('');
  const [tags, setTags] = useState('');
  const [isImporting, setIsImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  const handleFolderSelected = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setError(null);

    const rejected: string[] = [];
    const accepted: SelectedFile[] = [];

    for (const file of Array.from(files)) {
      const ext = file.name.split('.').pop()?.toLowerCase() || '';
      if (IMAGE_EXTENSIONS.includes(ext)) {
        rejected.push(file.name);
        continue;
      }
      const relPath = (file as any).webkitRelativePath || file.name;
      accepted.push({ file, relativePath: relPath });
    }

    if (rejected.length > 0) {
      setError(
        `Skipped ${rejected.length} image file(s) — only 3D models, PDFs and archives are allowed.`,
      );
    }

    if (accepted.length > MAX_IMPORT_FILES) {
      setError(
        `Too many files: ${accepted.length} selected, maximum is ${MAX_IMPORT_FILES} per import.`,
      );
      setSelectedFiles([]);
      return;
    }

    setSelectedFiles(accepted);
  };

  const removeFile = (index: number) => {
    setSelectedFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const handleImport = async () => {
    if (selectedFiles.length === 0) return;
    setError(null);
    setIsImporting(true);

    const formData = new FormData();
    const relativePaths = selectedFiles.map((f) => f.relativePath);
    selectedFiles.forEach(({ file }) => formData.append('files', file));
    formData.append('relativePaths', JSON.stringify(relativePaths));
    formData.append('collectionId', collectionId || '');
    formData.append('tags', tags || '');

    try {
      const res = await apiFetch('/api/admin/import/local-folder', {
        method: 'POST',
        body: formData,
      });

      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error(data?.error || `Import failed (HTTP ${res.status})`);
      }

      onImportSuccess();
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Folder import failed');
    } finally {
      setIsImporting(false);
    }
  };

  return (
    <ErrorBoundary>
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
        <div className="bg-[#18181e] border border-[#2d2d38] rounded-2xl w-full max-w-xl max-h-[90vh] overflow-y-auto flex flex-col shadow-2xl">
          {/* Header */}
          <div className="flex items-center justify-between px-6 py-4 border-b border-[#262632]">
            <div className="flex items-center gap-2">
              <Folder className="w-5 h-5 text-cyan-400" />
              <h2 className="text-base font-bold text-white">Import Folder</h2>
            </div>
            <button
              onClick={onClose}
              className="p-1.5 text-neutral-400 hover:text-white rounded-lg hover:bg-white/5 transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="p-6 flex flex-col gap-4">
            {error && (
              <div className="flex items-start gap-3 p-4 bg-red-950/30 border border-red-800/50 rounded-xl text-xs text-red-200">
                <AlertCircle className="w-5 h-5 shrink-0 text-red-400 mt-0.5" />
                <p className="flex-1 min-w-0">{error}</p>
              </div>
            )}

            {/* Folder picker */}
            <div
              onClick={() => folderInputRef.current?.click()}
              className="border-2 border-dashed border-[#343444] hover:border-cyan-500/60 bg-[#131317]/60 hover:bg-[#15151c] rounded-xl p-6 flex flex-col items-center justify-center text-center cursor-pointer transition-colors"
            >
              <input
                type="file"
                ref={folderInputRef}
                multiple
                className="hidden"
                {...({ webkitdirectory: '', directory: '' } as any)}
                onChange={(e) => handleFolderSelected(e.target.files)}
              />
              <div className="w-12 h-12 rounded-full bg-cyan-600/10 border border-cyan-500/20 flex items-center justify-center text-cyan-400 mb-3">
                <Folder className="w-6 h-6" />
              </div>
              <p className="text-sm font-semibold text-neutral-200">
                Select a folder to import{' '}
                <span className="text-cyan-400 underline">browse</span>
              </p>
              <p className="text-xs text-neutral-500 mt-1">
                Root files become individual models; each subfolder becomes one combined model.
                Max {MAX_IMPORT_FILES} files.
              </p>
            </div>

            {/* Selected files list */}
            {selectedFiles.length > 0 && (
              <div className="flex flex-col gap-1.5 max-h-36 overflow-y-auto pr-1">
                {selectedFiles.map((f, i) => (
                  <div
                    key={i}
                    className="flex items-center justify-between p-2 bg-[#202028] border border-[#2c2c38] rounded-lg text-xs"
                  >
                    <div className="flex items-center gap-2 truncate">
                      {f.file.name.toLowerCase().endsWith('.pdf') ? (
                        <FileText className="w-3.5 h-3.5 text-red-400 shrink-0" />
                      ) : (
                        <FileCode className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                      )}
                      <span className="truncate text-neutral-200">{f.relativePath}</span>
                      <span className="text-neutral-500 font-mono text-[10px] shrink-0">
                        ({(f.file.size / 1024 / 1024).toFixed(2)} MB)
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => removeFile(i)}
                      className="p-1 text-neutral-500 hover:text-red-400"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Metadata */}
            <div className="flex flex-col gap-3">
              <div>
                <label className="block text-xs font-semibold text-neutral-300 mb-1">Tags</label>
                <TagInput value={tags} onChange={setTags} suggestions={availableTags} />
              </div>
              <div>
                <label className="block text-xs font-semibold text-neutral-300 mb-1">
                  Assign to Collection
                </label>
                <select
                  value={collectionId}
                  onChange={(e) => setCollectionId(e.target.value)}
                  className="w-full bg-[#131317] border border-[#343444] rounded-lg px-3 py-2 text-xs text-white focus:outline-none focus:border-blue-500"
                >
                  <option value="">No Collection (Vault Root)</option>
                  {collections.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.parent_folder_id ? `└── ${c.name}` : c.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Actions */}
            <div className="flex items-center justify-end gap-3 pt-3 border-t border-[#262632]">
              <button
                type="button"
                onClick={onClose}
                disabled={isImporting}
                className="px-4 py-2 text-xs font-medium text-neutral-400 hover:text-white rounded-lg transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleImport}
                disabled={isImporting || selectedFiles.length === 0}
                className="flex items-center gap-1.5 px-5 py-2 text-xs font-semibold text-white bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg shadow-md shadow-cyan-600/20 transition-all"
              >
                {isImporting ? (
                  <>
                    <div className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                    Importing...
                  </>
                ) : (
                  <>
                    <CheckCircle className="w-3.5 h-3.5" />
                    Import Folder
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    </ErrorBoundary>
  );
};