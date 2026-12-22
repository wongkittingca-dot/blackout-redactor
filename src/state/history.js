/**
 * Lightweight immutable snapshot Undo/Redo stack for redaction actions
 * (manual PDF boxes, match toggles, and custom text/regex rules).
 */
export function createHistoryManager(maxDepth = 60) {
  let undoStack = [];
  let redoStack = [];

  function cloneSnapshot(snap) {
    return {
      manualBoxes: (snap.manualBoxes || []).map((b) => ({ ...b })),
      customRules: (snap.customRules || []).map((r) => ({ ...r })),
      matchToggles: { ...(snap.matchToggles || {}) },
    };
  }

  return {
    push(snapshot) {
      undoStack.push(cloneSnapshot(snapshot));
      if (undoStack.length > maxDepth) {
        undoStack.shift();
      }
      redoStack = [];
    },
    undo(currentSnapshot) {
      if (undoStack.length === 0) return null;
      redoStack.push(cloneSnapshot(currentSnapshot));
      return cloneSnapshot(undoStack.pop());
    },
    redo(currentSnapshot) {
      if (redoStack.length === 0) return null;
      undoStack.push(cloneSnapshot(currentSnapshot));
      return cloneSnapshot(redoStack.pop());
    },
    clear() {
      undoStack = [];
      redoStack = [];
    },
    canUndo() {
      return undoStack.length > 0;
    },
    canRedo() {
      return redoStack.length > 0;
    },
    counts() {
      return { undo: undoStack.length, redo: redoStack.length };
    },
  };
}
