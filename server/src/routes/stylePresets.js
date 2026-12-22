import { Router } from 'express';
import {
  approveBuiltinStylePreset, createStylePreset, listBuiltinStylePresets, listStylePresets,
  setActiveStylePreset, updateBuiltinStylePreset, updateStylePreset,
} from '../services/stylePresets.js';
import { previewStylePresetImport } from '../services/stylePresetImport.js';
import { asyncHandler, sendCancellableJson } from '../util.js';

const router = Router();

router.get('/', (req, res) => res.set('Cache-Control', 'no-store').json(listStylePresets(req.user.id)));
router.post('/', (req, res) => {
  createStylePreset(req.user.id, req.body);
  res.status(201).json(listStylePresets(req.user.id));
});

router.post('/import', asyncHandler((req, res) => sendCancellableJson(res, async signal => ({
  draft: await previewStylePresetImport(req.body, { userId: req.user.id, signal }),
}))));

router.put('/active/:category', (req, res) => {
  setActiveStylePreset(req.user.id, req.params.category, req.body?.styleId);
  res.json(listStylePresets(req.user.id));
});

router.put('/:id', (req, res) => {
  updateStylePreset(req.user.id, req.params.id, req.body);
  res.json(listStylePresets(req.user.id));
});

export const builtinStylePresetRoutes = Router();

builtinStylePresetRoutes.get('/', (_req, res) => res.set('Cache-Control', 'no-store').json(listBuiltinStylePresets()));
builtinStylePresetRoutes.put('/:id', (req, res) => {
  updateBuiltinStylePreset(req.params.id, req.body);
  res.json(listBuiltinStylePresets());
});
builtinStylePresetRoutes.post('/:id/approve', (req, res) => {
  approveBuiltinStylePreset(req.params.id, req.body);
  res.json(listBuiltinStylePresets());
});

export default router;
