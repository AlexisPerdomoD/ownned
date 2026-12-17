package node

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"ownned/internal/app/group"
	"ownned/internal/app/identity"
	"ownned/internal/app/storage"
	"ownned/internal/domain"

	"uuid"
)

type fakeAccessChecker struct {
	allow         bool
	checkedNodeID []domain.NodeID
}

func (f *fakeAccessChecker) HasNodeAccessToFromPath(
	_ context.Context,
	_ domain.NodePath,
	_ domain.GroupUsrAccess,
) (bool, error) {
	return f.allow, nil
}

func (f *fakeAccessChecker) HasNodeAccessTo(
	_ context.Context,
	nodeID domain.NodeID,
	_ domain.GroupUsrAccess,
) (bool, error) {
	f.checkedNodeID = append(f.checkedNodeID, nodeID)
	return f.allow, nil
}

func (f *fakeAccessChecker) GetNodeAccess(
	_ context.Context,
	_ domain.NodeID,
) (*domain.GroupUsrAccess, error) {
	return nil, nil
}

func (f *fakeAccessChecker) HasGroupAccessTo(
	_ context.Context,
	_ domain.GroupID,
	_ domain.GroupUsrAccess,
) (bool, error) {
	return f.allow, nil
}

var _ group.AccessChecker = (*fakeAccessChecker)(nil)

type fakeNodeRepository struct {
	NodeRepository
	nodes       map[domain.NodeID]domain.Node
	displayPath map[domain.NodeID]string
	deleted     []domain.NodeID
}

func (r *fakeNodeRepository) GetByID(
	_ context.Context,
	id domain.NodeID,
) (*domain.Node, error) {
	n, ok := r.nodes[id]
	if !ok {
		return nil, nil
	}
	return &n, nil
}

func (r *fakeNodeRepository) GetDisplayPathByID(
	_ context.Context,
	id domain.NodeID,
) (*string, error) {
	path, ok := r.displayPath[id]
	if !ok {
		return nil, nil
	}
	return &path, nil
}

func (r *fakeNodeRepository) Delete(_ context.Context, id domain.NodeID) error {
	r.deleted = append(r.deleted, id)
	delete(r.nodes, id)
	return nil
}

type fakeDocRepository struct {
	DocRepository
	docs      map[domain.DocID]domain.Doc
	byPath    map[domain.NodePath][]domain.Doc
	pathsUsed []domain.NodePath
}

func (r *fakeDocRepository) GetByID(
	_ context.Context,
	id domain.DocID,
) (*domain.Doc, error) {
	doc, ok := r.docs[id]
	if !ok {
		return nil, nil
	}
	return &doc, nil
}

func (r *fakeDocRepository) GetAllFromPath(
	_ context.Context,
	path domain.NodePath,
) ([]domain.Doc, error) {
	r.pathsUsed = append(r.pathsUsed, path)
	docs := r.byPath[path]
	out := make([]domain.Doc, len(docs))
	copy(out, docs)
	return out, nil
}

type fakeStorage struct {
	mu           sync.Mutex
	objects      map[storage.FKey][]byte
	downloadKeys []storage.FKey
	deleteKeys   []storage.FKey
	deleted      chan storage.FKey
}

func newFakeStorage(objects map[storage.FKey]string) *fakeStorage {
	converted := make(map[storage.FKey][]byte, len(objects))
	for key, content := range objects {
		converted[key] = []byte(content)
	}
	return &fakeStorage{
		objects: converted,
		deleted: make(chan storage.FKey, len(objects)+1),
	}
}

func (s *fakeStorage) Put(_ context.Context, _ storage.UploadCmd) (uint64, error) {
	return 0, io.ErrUnexpectedEOF
}

func (s *fakeStorage) Download(
	_ context.Context,
	cmd storage.DownloadCmd,
) (io.ReadCloser, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.downloadKeys = append(s.downloadKeys, cmd.Key)

	content, ok := s.objects[cmd.Key]
	if !ok {
		return nil, storage.ErrFileNotFound
	}

	if cmd.Offset >= uint64(len(content)) {
		return io.NopCloser(bytes.NewReader(nil)), nil
	}

	content = content[cmd.Offset:]
	if cmd.Limit > 0 && cmd.Limit < uint64(len(content)) {
		content = content[:cmd.Limit]
	}

	return io.NopCloser(bytes.NewReader(content)), nil
}

func (s *fakeStorage) Delete(_ context.Context, key storage.FKey) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if _, ok := s.objects[key]; !ok {
		return storage.ErrFileNotFound
	}

	delete(s.objects, key)
	s.deleteKeys = append(s.deleteKeys, key)
	s.deleted <- key
	return nil
}

func (s *fakeStorage) has(key storage.FKey) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.objects[key]
	return ok
}

func (s *fakeStorage) deletedKeys() []storage.FKey {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]storage.FKey, len(s.deleteKeys))
	copy(out, s.deleteKeys)
	return out
}

func (s *fakeStorage) downloads() []storage.FKey {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]storage.FKey, len(s.downloadKeys))
	copy(out, s.downloadKeys)
	return out
}

func newTestLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func testContext(t *testing.T, role domain.UsrRole) context.Context {
	t.Helper()
	return identity.Set(context.Background(), identity.Identity{
		ID:   uuid.NewV7(),
		Role: role,
	})
}

func TestDownloadNodeFileUsesDocNodeIDAsStorageKey(t *testing.T) {
	nodeID := uuid.NewV7()
	docID := uuid.NewV7()

	const content = "stored file content"

	docs := &fakeDocRepository{
		docs: map[domain.DocID]domain.Doc{
			docID: {
				ID:          docID,
				NodeID:      nodeID,
				Filename:    "report.txt",
				MimeType:    "text/plain",
				SizeInBytes: uint64(len(content)),
			},
		},
	}
	nodes := &fakeNodeRepository{}
	access := &fakeAccessChecker{allow: true}
	files := newFakeStorage(map[storage.FKey]string{nodeID: content})

	uc := NewDownloadDocUseCase(access, nodes, docs, files)
	ctx := testContext(t, domain.NormalUsrRole)

	doc, file, err := uc.Execute(ctx, DownloadNodeFileInput{
		DocID: docID,
	})
	if err != nil {
		t.Fatalf("download failed: %v", err)
	}
	defer func() { _ = file.Close() }()

	if doc.ID != docID {
		t.Fatalf("expected doc %s, got %s", docID, doc.ID)
	}

	got, err := io.ReadAll(file)
	if err != nil {
		t.Fatalf("read downloaded content: %v", err)
	}
	if string(got) != content {
		t.Fatalf("expected content %q, got %q", content, got)
	}

	downloads := files.downloads()
	if len(downloads) != 1 || downloads[0] != nodeID {
		t.Fatalf("expected storage download keyed by node %s, got %v", nodeID, downloads)
	}
	if len(access.checkedNodeID) != 1 || access.checkedNodeID[0] != nodeID {
		t.Fatalf("expected access check for node %s, got %v", nodeID, access.checkedNodeID)
	}
}

func TestDownloadNodeFileAppliesRangeToStoredObject(t *testing.T) {
	nodeID := uuid.NewV7()
	docID := uuid.NewV7()

	const content = "0123456789"

	docs := &fakeDocRepository{
		docs: map[domain.DocID]domain.Doc{
			docID: {
				ID:          docID,
				NodeID:      nodeID,
				MimeType:    "text/plain",
				SizeInBytes: uint64(len(content)),
			},
		},
	}
	files := newFakeStorage(map[storage.FKey]string{nodeID: content})

	uc := NewDownloadDocUseCase(&fakeAccessChecker{allow: true}, &fakeNodeRepository{}, docs, files)
	ctx := testContext(t, domain.NormalUsrRole)

	_, file, err := uc.Execute(ctx, DownloadNodeFileInput{
		DocID:  docID,
		Offset: 2,
		Limit:  4,
	})
	if err != nil {
		t.Fatalf("download failed: %v", err)
	}
	defer func() { _ = file.Close() }()

	got, err := io.ReadAll(file)
	if err != nil {
		t.Fatalf("read range: %v", err)
	}
	if string(got) != "2345" {
		t.Fatalf("expected range %q, got %q", "2345", got)
	}
}

func TestDeleteNodeFileDeletesTargetNodeAndItsStorageObject(t *testing.T) {
	targetNodeID := uuid.NewV7()
	targetDocID := uuid.NewV7()
	otherNodeID := uuid.NewV7()
	otherDocID := uuid.NewV7()

	targetNode := domain.Node{
		ID:   targetNodeID,
		Name: "target.txt",
		Type: domain.FileNodeType,
		Path: domain.NodePath("usrs.root." + targetNodeID.String()),
	}
	otherNode := domain.Node{
		ID:   otherNodeID,
		Name: "other.txt",
		Type: domain.FileNodeType,
		Path: domain.NodePath("usrs.root." + otherNodeID.String()),
	}

	nodes := &fakeNodeRepository{
		nodes: map[domain.NodeID]domain.Node{
			targetNodeID: targetNode,
			otherNodeID:  otherNode,
		},
	}
	docs := &fakeDocRepository{
		docs: map[domain.DocID]domain.Doc{
			targetDocID: {
				ID:       targetDocID,
				NodeID:   targetNodeID,
				Filename: "target.txt",
			},
			otherDocID: {
				ID:       otherDocID,
				NodeID:   otherNodeID,
				Filename: "other.txt",
			},
		},
	}
	files := newFakeStorage(map[storage.FKey]string{
		targetNodeID: "target contents",
		otherNodeID:  "other contents",
	})

	uc := NewDeleteDocUseCase(
		&fakeAccessChecker{allow: true},
		files,
		docs,
		nodes,
		newTestLogger(),
	)
	ctx := testContext(t, domain.NormalUsrRole)

	got, err := uc.Execute(ctx, targetDocID)
	if err != nil {
		t.Fatalf("delete doc failed: %v", err)
	}
	if got == nil || got.Doc.ID != targetDocID {
		t.Fatalf("expected deleted doc %s in result, got %#v", targetDocID, got)
	}

	if len(nodes.deleted) != 1 || nodes.deleted[0] != targetNodeID {
		t.Fatalf("expected node delete %s, got %v", targetNodeID, nodes.deleted)
	}

	deletedKeys := files.deletedKeys()
	if len(deletedKeys) != 1 || deletedKeys[0] != targetNodeID {
		t.Fatalf("expected storage delete keyed by node %s, got %v", targetNodeID, deletedKeys)
	}
	if !files.has(otherNodeID) {
		t.Fatalf("expected storage object for other node %s to remain", otherNodeID)
	}
	if nodes.nodes[otherNodeID].ID != otherNodeID {
		t.Fatalf("expected other node %s to remain", otherNodeID)
	}
}

func TestDeleteNodeDeletesAllDocStorageObjectsByNodeID(t *testing.T) {
	folderID := uuid.NewV7()
	firstNodeID := uuid.NewV7()
	secondNodeID := uuid.NewV7()
	otherPathNodeID := uuid.NewV7()

	folderPath := domain.NodePath("usrs.root")
	folder := domain.Node{
		ID:   folderID,
		Name: "root",
		Type: domain.FolderNodeType,
		Path: folderPath,
	}

	firstDoc := domain.Doc{
		ID:       uuid.NewV7(),
		NodeID:   firstNodeID,
		Filename: "first.txt",
	}
	secondDoc := domain.Doc{
		ID:       uuid.NewV7(),
		NodeID:   secondNodeID,
		Filename: "second.txt",
	}
	otherDoc := domain.Doc{
		ID:       uuid.NewV7(),
		NodeID:   otherPathNodeID,
		Filename: "other.txt",
	}
	otherPath := domain.NodePath("usrs.other")

	nodes := &fakeNodeRepository{
		nodes: map[domain.NodeID]domain.Node{
			folderID: folder,
		},
	}
	docs := &fakeDocRepository{
		byPath: map[domain.NodePath][]domain.Doc{
			folderPath: {firstDoc, secondDoc},
			otherPath:  {otherDoc},
		},
	}
	files := newFakeStorage(map[storage.FKey]string{
		firstNodeID:     "first contents",
		secondNodeID:    "second contents",
		otherPathNodeID: "other contents",
	})
	access := &fakeAccessChecker{allow: true}

	uc := NewDeleteNodeUseCase(
		access,
		nodes,
		docs,
		files,
		newTestLogger(),
	)
	ctx := testContext(t, domain.NormalUsrRole)

	if err := uc.Execute(ctx, folderID); err != nil {
		t.Fatalf("delete node failed: %v", err)
	}

	if len(nodes.deleted) != 1 || nodes.deleted[0] != folderID {
		t.Fatalf("expected node delete %s, got %v", folderID, nodes.deleted)
	}
	if len(docs.pathsUsed) != 1 || docs.pathsUsed[0] != folderPath {
		t.Fatalf("expected docs lookup for path %s, got %v", folderPath, docs.pathsUsed)
	}

	deleted := map[storage.FKey]bool{}
	timeout := time.After(2 * time.Second)
	for len(deleted) < 2 {
		select {
		case key := <-files.deleted:
			deleted[key] = true
		case <-timeout:
			t.Fatalf("timed out waiting for storage cleanup; deleted so far: %v", files.deletedKeys())
		}
	}

	if !deleted[firstNodeID] || !deleted[secondNodeID] {
		t.Fatalf("expected storage objects %s and %s deleted, got %v", firstNodeID, secondNodeID, deleted)
	}
	if !files.has(otherPathNodeID) {
		t.Fatalf("storage cleanup deleted object %s outside the node path", otherPathNodeID)
	}
}
