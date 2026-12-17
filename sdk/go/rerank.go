package lmfpd

import (
	"context"
	_ "embed"
	"encoding/binary"
	"errors"
	"math"
	"sort"
	"sync"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
)

// The executable comes from this package, never from a downloaded detector.
//
//go:embed rerank.wasm
var kernelBytes []byte

var loadKernel = sync.OnceValues(func() (api.Module, error) {
	ctx := context.Background()
	runtime := wazero.NewRuntime(ctx)
	return runtime.Instantiate(ctx, kernelBytes)
})

// One instance owns both the scratch buffer and a bounded cache of reference descriptors.
var kernelLock sync.Mutex

func adjustShortlist(scores []float64, answers [][]int, references [][]float64) error {
	top := make([]int, len(scores))
	for i := range top {
		top[i] = i
	}
	sort.SliceStable(top, func(i, j int) bool { return scores[top[i]] > scores[top[j]] })
	top = top[:min(4, len(top))]
	words := []uint32{uint32(len(top))}
	for _, i := range top {
		for _, v := range references[i] {
			words = append(words, uint32(v))
		}
	}
	for _, answer := range answers {
		if len(answer) < 80 {
			return nil
		}
		words = append(words, uint32(len(answer)))
		for _, v := range answer {
			words = append(words, uint32(v))
		}
	}
	kernel, err := loadKernel()
	if err != nil {
		return err
	}
	kernelLock.Lock()
	defer kernelLock.Unlock()
	ctx := context.Background()
	start, err := kernel.ExportedFunction("allocate").Call(ctx, uint64(len(words)))
	if err != nil {
		return err
	}
	memory := kernel.Memory()
	input, ok := memory.Read(uint32(start[0]), uint32(len(words)*4))
	if !ok {
		return errors.New("invalid shortlist buffer")
	}
	for i, v := range words {
		binary.LittleEndian.PutUint32(input[4*i:], v)
	}
	output, err := kernel.ExportedFunction("adjust").Call(ctx)
	if err != nil {
		return err
	}
	if output[0] == 0 {
		return errors.New("invalid shortlist reference groups")
	}
	for j, i := range top {
		delta, ok := memory.ReadFloat64Le(uint32(output[0]) + uint32(8*j))
		if !ok || math.IsNaN(delta) || math.IsInf(delta, 0) {
			return errNonFinite
		}
		scores[i] += delta
	}
	return nil
}
