const express = require('express');
const { Sequelize, DataTypes, Op } = require('sequelize');
const app = express();

app.use(express.json());

// =========================================================================
// 1. DATABASE SETUP & MODELS (Self-contained SQLite)
// =========================================================================
const sequelize = new Sequelize({
    dialect: 'sqlite',
    storage: './atomquest_database.sqlite',
    logging: false
});

// User Model
const User = sequelize.define('User', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    name: { type: DataTypes.STRING, allowNull: false },
    email: { type: DataTypes.STRING, allowNull: false, unique: true },
    role: { type: DataTypes.ENUM('EMPLOYEE', 'MANAGER', 'ADMIN'), defaultValue: 'EMPLOYEE' },
    managerId: { type: DataTypes.UUID, allowNull: true }
});

// Goal Sheet Model
const GoalSheet = sequelize.define('GoalSheet', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    userId: { type: DataTypes.UUID, allowNull: false },
    period: { type: DataTypes.STRING, allowNull: false }, // e.g., "2026-Q1"
    status: { type: DataTypes.ENUM('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REWORK'), defaultValue: 'DRAFT' },
    isLocked: { type: DataTypes.BOOLEAN, defaultValue: false }
});

// Goal Model
const Goal = sequelize.define('Goal', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    goalSheetId: { type: DataTypes.UUID, allowNull: false },
    thrustArea: { type: DataTypes.STRING, allowNull: false },
    title: { type: DataTypes.STRING, allowNull: false },
    description: { type: DataTypes.TEXT },
    uom: { type: DataTypes.ENUM('NUMERIC_MIN', 'NUMERIC_MAX', 'TIMELINE', 'ZERO_BASED'), allowNull: false },
    target: { type: DataTypes.FLOAT, allowNull: false },
    deadline: { type: DataTypes.DATE, allowNull: true },
    weightage: { type: DataTypes.INTEGER, allowNull: false },
    isShared: { type: DataTypes.BOOLEAN, defaultValue: false },
    primaryOwnerId: { type: DataTypes.UUID, allowNull: true },
    
    // Tracking & Check-ins
    actualAchievement: { type: DataTypes.FLOAT, allowNull: true },
    completionDate: { type: DataTypes.DATE, allowNull: true },
    progressStatus: { type: DataTypes.ENUM('NOT_STARTED', 'ON_TRACK', 'COMPLETED'), defaultValue: 'NOT_STARTED' },
    managerComment: { type: DataTypes.TEXT, allowNull: true }
});

// Audit Log Model
const AuditLog = sequelize.define('AuditLog', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    goalId: { type: DataTypes.UUID, allowNull: false },
    changedBy: { type: DataTypes.STRING, allowNull: false },
    field: { type: DataTypes.STRING, allowNull: false },
    oldValue: { type: DataTypes.STRING },
    newValue: { type: DataTypes.STRING }
});

// Defining Relations
User.hasMany(GoalSheet, { foreignKey: 'userId' });
GoalSheet.belongsTo(User, { foreignKey: 'userId' });
GoalSheet.hasMany(Goal, { foreignKey: 'goalSheetId', as: 'goals', onDelete: 'CASCADE' });
Goal.belongsTo(GoalSheet, { foreignKey: 'goalSheetId' });

// =========================================================================
// 2. CORE BUSINESS UTILITIES (Validation & Scoring Formulas)
// =========================================================================

// Phase 1 System-Enforced Validations [cite: 17, 18, 19, 20]
const validateGoalSheetRules = (goals) => {
    if (!goals || !Array.isArray(goals)) return { valid: false, error: "Goals must be provided as an array." };
    if (goals.length === 0) return { valid: false, error: "Goal sheet cannot be empty." };
    if (goals.length > 8) return { valid: false, error: "Maximum number of goals per employee is 8." }; [cite: 20]

    let totalWeightage = 0;
    for (const goal of goals) {
        if (!goal.weightage || goal.weightage < 10) {
            return { valid: false, error: `Goal '${goal.title || 'Untitled'}' violates minimum weightage rule (Min 10% per goal).` }; [cite: 19]
        }
        totalWeightage += goal.weightage;
    }

    if (totalWeightage !== 100) {
        return { valid: false, error: `Total weightage across all goals must equal exactly 100%. Current: ${totalWeightage}%` }; [cite: 18]
    }

    return { valid: true };
};

// Phase 2 System-Computed Progress Scores [cite: 31, 32, 33]
const calculateProgressScore = (goal) => {
    const { uom, target, actualAchievement, deadline, completionDate } = goal;
    if (actualAchievement === null || actualAchievement === undefined) return 0;

    switch (uom) {
        case 'NUMERIC_MIN': // Higher is better [cite: 32]
            return target > 0 ? (actualAchievement / target) * 100 : 0; [cite: 32]
        case 'NUMERIC_MAX': // Lower is better [cite: 32]
            return actualAchievement > 0 ? (target / actualAchievement) * 100 : 0; [cite: 32]
        case 'TIMELINE': // Date-based [cite: 33]
            if (!deadline || !completionDate) return 0;
            return new Date(completionDate) <= new Date(deadline) ? 100 : 0; [cite: 33]
        case 'ZERO_BASED': // Zero = Success [cite: 33]
            return actualAchievement === 0 ? 100 : 0; [cite: 33]
        default:
            return 0;
    }
};

// =========================================================================
// 3. API ROUTES
// =========================================================================

// 3.1 EMPLOYEE APIS: Goal Creation & Submissions
app.post('/api/goalsheet', async (req, res) => {
    try {
        const { userId, period, goals } = req.body;

        // Run Mandatory Phase 1 Validations [cite: 12]
        const validation = validateGoalSheetRules(goals);
        if (!validation.valid) return res.status(400).json({ error: validation.error });

        // Ensure user sheet isn't locked [cite: 23]
        const existingSheet = await GoalSheet.findOne({ where: { userId, period } });
        if (existingSheet && existingSheet.isLocked) {
            return res.status(403).json({ error: "Goal sheet is locked. Modifications require Admin intervention." }); [cite: 23]
        }

        // Upsert Goal Sheet Header
        let goalSheet = existingSheet;
        if (!goalSheet) {
            goalSheet = await GoalSheet.create({ userId, period, status: 'DRAFT' });
        } else {
            goalSheet.status = 'DRAFT';
            await goalSheet.save();
            await Goal.destroy({ where: { goalSheetId: goalSheet.id } }); // Clear previous draft items
        }

        // Insert individual goals [cite: 13]
        const goalRecords = goals.map(g => ({ ...g, goalSheetId: goalSheet.id }));
        await Goal.bulkCreate(goalRecords);

        return res.status(201).json({ message: "Goal sheet saved successfully as DRAFT.", goalSheetId: goalSheet.id });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// Submit Goal Sheet to Manager [cite: 21, 35]
app.post('/api/goalsheet/:id/submit', async (req, res) => {
    try {
        const sheet = await GoalSheet.findByPk(req.params.id);
        if (!sheet) return res.status(404).json({ error: "Goal sheet not found." });
        if (sheet.isLocked) return res.status(403).json({ error: "Cannot submit a locked goal sheet." });

        sheet.status = 'PENDING_APPROVAL';
        await sheet.save();
        return res.json({ message: "Goal sheet submitted to L1 Manager for review.", status: sheet.status });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// Update Quarterly Actual Achievement [cite: 27, 28]
app.put('/api/goals/:id/achievement', async (req, res) => {
    try {
        const { actualAchievement, completionDate, progressStatus } = req.body;
        const goal = await Goal.findByPk(req.params.id);
        if (!goal) return res.status(404).json({ error: "Goal target node not found." });

        goal.actualAchievement = actualAchievement;
        goal.completionDate = completionDate ? new Date(completionDate) : null;
        goal.progressStatus = progressStatus || 'ON_TRACK'; [cite: 29]
        await goal.save();

        // Dynamic score metrics return [cite: 31]
        const computedScore = calculateProgressScore(goal);
        return res.json({ message: "Progress logged successfully.", computedScore, progressStatus: goal.progressStatus });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// 3.2 MANAGER APIS: Approvals & Cascading KPIs [cite: 21, 24]
app.post('/api/goalsheet/:id/review', async (req, res) => {
    try {
        const { action, managerComment, inlineEdits } = req.body; // action: 'APPROVE' or 'REWORK'
        const sheet = await GoalSheet.findByPk(req.params.id, { include: ['goals'] });
        if (!sheet) return res.status(404).json({ error: "Goal sheet record missing." });

        if (action === 'REWORK') {
            sheet.status = 'REWORK';
            await sheet.save();
            return res.json({ message: "Goal sheet returned back to employee for modification." }); [cite: 22]
        }

        if (action === 'APPROVE') {
            // Apply inline edits to targets or weights if performed by manager [cite: 22]
            if (inlineEdits && Array.isArray(inlineEdits)) {
                for (const edit of inlineEdits) {
                    const targetGoal = sheet.goals.find(g => g.id === edit.id);
                    if (targetGoal) {
                        targetGoal.weightage = edit.weightage || targetGoal.weightage;
                        targetGoal.target = edit.target !== undefined ? edit.target : targetGoal.target;
                        await targetGoal.save();
                    }
                }
                // Re-verify business compliance weights post inline edits [cite: 22]
                const refreshedGoals = await Goal.findAll({ where: { goalSheetId: sheet.id } });
                const check = validateGoalSheetRules(refreshedGoals);
                if (!check.valid) return res.status(400).json({ error: `Manager adjustments invalid: ${check.error}` });
            }

            sheet.status = 'APPROVED';
            sheet.isLocked = true; // Lock further interaction without administrative execution [cite: 23]
            await sheet.save();
            return res.json({ message: "Goal sheet approved and locked successfully.", status: sheet.status });
        }

        return res.status(400).json({ error: "Invalid workflow command execution parameter." });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// Push/Share Departmental KPI [cite: 24]
app.post('/api/manager/share-kpi', async (req, res) => {
    try {
        const { targetUserIds, thrustArea, title, description, uom, target, weightage } = req.body;

        for (const userId of targetUserIds) {
            // Find current period sheet or open a new one
            let [sheet] = await GoalSheet.findOrCreate({
                where: { userId, period: '2026-FullYear', isLocked: false },
                defaults: { status: 'DRAFT' }
            });

            await Goal.create({
                goalSheetId: sheet.id,
                thrustArea,
                title,
                description,
                uom,
                target,
                weightage,
                isShared: true // Marks read-only restriction flags for UI rendering context [cite: 24, 25]
            });
        }
        return res.json({ message: `Shared KPI cascaded successfully to ${targetUserIds.length} employees.` }); [cite: 24]
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// 3.3 ADMIN APIS: Audits & Analytical Reporting Operations [cite: 37, 41, 54]
app.get('/api/admin/report/achievements', async (req, res) => {
    try {
        const goals = await Goal.findAll({
            include: [{ model: GoalSheet, include: [User] }]
        });

        // Map to structured output suitable for dashboard arrays or file conversions [cite: 39]
        const dataReport = goals.map(g => {
            const progress = calculateProgressScore(g);
            return {
                EmployeeName: g.GoalSheet?.User?.name || 'N/A',
                Email: g.GoalSheet?.User?.email || 'N/A',
                Period: g.GoalSheet?.period,
                ThrustArea: g.thrustArea,
                GoalTitle: g.title,
                Weightage: g.weightage,
                Target: g.target,
                Actual: g.actualAchievement,
                ProgressScore: `${progress.toFixed(2)}%`,
                Status: g.progressStatus [cite: 29]
            };
        });

        return res.json(dataReport);
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// Admin Goal Unlock Exception Handling [cite: 37]
app.post('/api/admin/unlock-goalsheet/:id', async (req, res) => {
    try {
        const sheet = await GoalSheet.findByPk(req.params.id);
        if (!sheet) return res.status(404).json({ error: "Target Goal sheet record missing." });

        sheet.isLocked = false;
        sheet.status = 'REWORK';
        await sheet.save();

        // Create log tracking entry [cite: 41]
        await AuditLog.create({
            goalId: sheet.id,
            changedBy: 'SYSTEM_ADMIN',
            field: 'isLocked',
            oldValue: 'true',
            newValue: 'false'
        });

        return res.json({ message: "Goal sheet unlocked and set to REWORK state for modifications.", status: sheet.status }); [cite: 37]
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// =========================================================================
// 4. SEED DATA & ENGINE RUNNERS
// =========================================================================
const seedInitialData = async () => {
    await User.bulkCreate([
        { id: '11111111-1111-1111-1111-111111111111', name: 'Alice Employee', email: 'alice@company.com', role: 'EMPLOYEE', managerId: '22222222-2222-2222-2222-222222222222' },
        { id: '22222222-2222-2222-2222-222222222222', name: 'Bob Manager', email: 'bob@company.com', role: 'MANAGER', managerId: '33333333-3333-3333-3333-333333333333' },
        { id: '33333333-3333-3333-3333-333333333333', name: 'Charlie Admin', email: 'charlie@company.com', role: 'ADMIN' }
    ], { ignoreDuplicates: true });
    console.log('✔ Test users injected (Alice Employee, Bob Manager, Charlie Admin).');
};

const PORT = process.env.PORT || 5000;
sequelize.sync({ force: false }).then(async () => {
    console.log('✔ Local SQLite database synced.');
    await seedInitialData();
    app.listen(PORT, () => console.log(`🚀 AtomQuest Engine active on port: ${PORT}`));
});