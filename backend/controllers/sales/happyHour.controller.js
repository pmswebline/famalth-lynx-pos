"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.deleteHappyHour = exports.updateHappyHour = exports.createHappyHour = exports.listHappyHours = void 0;
const toNumber = (val) => {
    const parsed = parseFloat(val);
    return Number.isFinite(parsed) ? parsed : 0;
};
async function discountConfig(req, tiers, parentItemId) {
    if (!Array.isArray(tiers))
        throw new Error('Discount tiers must be a list.');
    if (!tiers.length)
        return { discount_tiers: [] };
    const normalized = tiers.map(tier => ({
        min_qty: Number(tier?.min_qty),
        discount_amount: Number(tier?.discount_amount),
    })).sort((a, b) => a.min_qty - b.min_qty);
    if (normalized.some(({ min_qty, discount_amount }, index) => !Number.isFinite(min_qty) || min_qty <= 0 || !Number.isFinite(discount_amount) || discount_amount <= 0 ||
        (index > 0 && min_qty === normalized[index - 1].min_qty)))
        throw new Error('Enter unique positive quantities and positive discounts.');
    const id = Number(parentItemId);
    const item = Number.isSafeInteger(id) && id > 0 && await req.propertyDb.models.item_master.findOne({
        where: { id, outlet_id: req.user.outlet_id }, attributes: ['id']
    });
    if (!item)
        throw new Error('Select an item from this outlet for the quantity discount.');
    return {
        discount_tiers: normalized, parent_item_id: id, free_qty: 0,
        free_item_id: null, apply_to_all_happy_hour_items: false,
    };
}
const listHappyHours = async (req, res) => {
    try {
        const outlet_id = req.user?.outlet_id;
        const rules = await req.propertyDb.models.happy_hours.findAll({
            where: { outlet_id },
            include: [
                {
                    model: req.propertyDb.models.item_master,
                    as: 'parent_item',
                    attributes: ['id', 'item_name', 'item_code'],
                    required: false
                },
                {
                    model: req.propertyDb.models.item_master,
                    as: 'free_item',
                    attributes: ['id', 'item_name', 'item_code'],
                    required: false
                }
            ],
            order: [['id', 'ASC']]
        });
        return res.json({ success: true, data: rules });
    }
    catch (error) {
        return res.status(500).json({ success: false, error: error.message });
    }
};
exports.listHappyHours = listHappyHours;
const createHappyHour = async (req, res) => {
    try {
        const outlet_id = req.user.outlet_id;
        const { start_time, end_time, days_of_week, buy_qty, free_qty, apply_to_all_happy_hour_items, parent_item_id, free_item_id, is_active } = req.body;
        if (!start_time || !end_time) {
            return res.status(400).json({ success: false, message: 'start_time and end_time are required' });
        }
        let config;
        try {
            config = await discountConfig(req, req.body.discount_tiers ?? [], parent_item_id);
        }
        catch (error) {
            return res.status(400).json({ success: false, message: error.message });
        }
        const rule = await req.propertyDb.models.happy_hours.create({
            outlet_id,
            start_time,
            end_time,
            days_of_week: days_of_week || null,
            buy_qty: toNumber(buy_qty || 2),
            free_qty: toNumber(free_qty || 1),
            apply_to_all_happy_hour_items: apply_to_all_happy_hour_items !== false,
            parent_item_id: parent_item_id || null,
            free_item_id: free_item_id || null,
            is_active: is_active !== false,
            ...config
        });
        return res.json({ success: true, data: rule });
    }
    catch (error) {
        return res.status(500).json({ success: false, error: error.message });
    }
};
exports.createHappyHour = createHappyHour;
const updateHappyHour = async (req, res) => {
    try {
        const outlet_id = req.user.outlet_id;
        const { id } = req.params;
        const { start_time, end_time, days_of_week, buy_qty, free_qty, apply_to_all_happy_hour_items, parent_item_id, free_item_id, is_active } = req.body;
        const rule = await req.propertyDb.models.happy_hours.findOne({
            where: { id, outlet_id }
        });
        if (!rule) {
            return res.status(404).json({ success: false, message: 'Happy hour configuration not found' });
        }
        let config;
        try {
            config = await discountConfig(req, req.body.discount_tiers ?? rule.discount_tiers ?? [], parent_item_id === undefined ? rule.parent_item_id : parent_item_id);
        }
        catch (error) {
            return res.status(400).json({ success: false, message: error.message });
        }
        await rule.update({
            start_time: start_time !== undefined ? start_time : rule.start_time,
            end_time: end_time !== undefined ? end_time : rule.end_time,
            days_of_week: days_of_week !== undefined ? days_of_week || null : rule.days_of_week,
            buy_qty: buy_qty !== undefined ? toNumber(buy_qty) : rule.buy_qty,
            free_qty: free_qty !== undefined ? toNumber(free_qty) : rule.free_qty,
            apply_to_all_happy_hour_items: apply_to_all_happy_hour_items !== undefined
                ? apply_to_all_happy_hour_items
                : rule.apply_to_all_happy_hour_items,
            parent_item_id: parent_item_id !== undefined ? parent_item_id || null : rule.parent_item_id,
            free_item_id: free_item_id !== undefined ? free_item_id || null : rule.free_item_id,
            is_active: is_active !== undefined ? is_active : rule.is_active,
            ...config
        });
        return res.json({ success: true, data: rule });
    }
    catch (error) {
        return res.status(500).json({ success: false, error: error.message });
    }
};
exports.updateHappyHour = updateHappyHour;
const deleteHappyHour = async (req, res) => {
    try {
        const outlet_id = req.user.outlet_id;
        const { id } = req.params;
        const rule = await req.propertyDb.models.happy_hours.findOne({
            where: { id, outlet_id }
        });
        if (!rule) {
            return res.status(404).json({ success: false, message: 'Happy hour configuration not found' });
        }
        await rule.destroy();
        return res.json({ success: true, message: 'Happy hour configuration deleted successfully' });
    }
    catch (error) {
        return res.status(500).json({ success: false, error: error.message });
    }
};
exports.deleteHappyHour = deleteHappyHour;
module.exports = {
    listHappyHours: exports.listHappyHours,
    createHappyHour: exports.createHappyHour,
    updateHappyHour: exports.updateHappyHour,
    deleteHappyHour: exports.deleteHappyHour
};
