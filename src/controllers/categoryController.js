const Category = require('../models/Category');
const { pool } = require('../config/db');
const { dedupeCategories, normalizeKey, slugify } = require('../utils/categories');

// @desc    Get all categories
// @route   GET /api/categories
// @access  Public
const getCategories = async (req, res) => {
    try {
        const categories = await Category.find({});
        // Shoppers/admin see one entry per normalized category (case/plural/slug dupes collapsed, image preferred).
        res.json(req.query.all === '1' ? categories : dedupeCategories(categories));
    } catch (error) {
        res.status(500).json({ message: 'Server Error' });
    }
};

// @desc    Get single category
// @route   GET /api/categories/:id
// @access  Public
const getCategoryById = async (req, res) => {
    try {
        const category = await Category.findById(req.params.id);
        if (category) {
            res.json(category);
        } else {
            res.status(404).json({ message: 'Category not found' });
        }
    } catch (error) {
        res.status(500).json({ message: 'Server Error' });
    }
};

// @desc    Create a category
// @route   POST /api/categories
// @access  Private/Admin
const createCategory = async (req, res) => {
    try {
        const { name, image, isActive, parentCategory } = req.body;
        const slug = slugify(req.body.slug || name || '');
        if (!name || !slug) return res.status(400).json({ message: 'Category name is required' });
        const existing = await Category.find({});
        const key = normalizeKey(slug);
        if (existing.some((c) => normalizeKey(c.slug || c.name) === key || normalizeKey(c.name) === normalizeKey(name))) {
            return res.status(400).json({ message: 'Category with this name or slug already exists' });
        }
        const categoryData = { name: String(name).trim(), slug, image, isActive, parentCategory: parentCategory || null };
        const category = await Category.create(categoryData);
        res.status(201).json(category);
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

// @desc    Update a category
// @route   PUT /api/categories/:id
// @access  Private/Admin
const updateCategory = async (req, res) => {
    try {
        const category = await Category.findById(req.params.id);
        if (!category) {
            return res.status(404).json({ message: 'Category not found' });
        }

        const updatedData = {
            name: req.body.name || category.name,
            slug: req.body.slug || category.slug,
            ...(req.body.image !== undefined ? { image: req.body.image } : {}),
            ...(req.body.isActive !== undefined ? { isActive: req.body.isActive } : {}),
        };

        const updatedCategory = await Category.findByIdAndUpdate(req.params.id, updatedData, { new: true });
        res.json(updatedCategory);
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

// @desc    Delete a category
// @route   DELETE /api/categories/:id
// @access  Private/Admin
const deleteCategory = async (req, res) => {
    try {
        const category = await Category.findById(req.params.id);
        if (!category) {
            return res.status(404).json({ message: 'Category not found' });
        }
        await Category.findByIdAndDelete(req.params.id);
        res.json({ message: 'Category removed' });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

module.exports = {
    getCategories,
    getCategoryById,
    createCategory,
    updateCategory,
    deleteCategory
};
