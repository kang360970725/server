CREATE TABLE `finance_expenses` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `requestKey` VARCHAR(64) NOT NULL,
    `applicantId` INTEGER NOT NULL,
    `category` VARCHAR(40) NOT NULL,
    `payee` VARCHAR(80) NOT NULL,
    `purpose` VARCHAR(300) NOT NULL,
    `amount` DECIMAL(12, 2) NOT NULL,
    `incurredOn` CHAR(10) NOT NULL,
    `voucher` VARCHAR(200) NOT NULL,
    `status` VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    `reviewerId` INTEGER NULL,
    `reviewedAt` DATETIME(3) NULL,
    `reason` VARCHAR(200) NULL,
    `payerId` INTEGER NULL,
    `paidOn` CHAR(10) NULL,
    `paymentRef` VARCHAR(100) NULL,
    `recordedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `finance_expenses_requestKey_key`(`requestKey`),
    UNIQUE INDEX `finance_expenses_paymentRef_key`(`paymentRef`),
    INDEX `finance_expenses_status_paidOn_idx`(`status`, `paidOn`),
    INDEX `finance_expenses_applicantId_createdAt_idx`(`applicantId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

INSERT INTO `Permission` (`key`,name,module,type,parentId,createdAt,updatedAt)
SELECT p.code,p.label,'finance','PAGE',m.id,NOW(),NOW()
FROM (SELECT 'finance:expense:apply' code,'费用报销申请' label UNION ALL SELECT 'finance:expense:manage','费用审核及付款') p
LEFT JOIN `Permission` m ON m.`key`='menu:finance';
INSERT IGNORE INTO `_PermissionToRole` (A,B)
SELECT p.id,r.id FROM `Permission` p JOIN `Role` r ON r.name='FINANCE_MANAGER'
WHERE p.`key` IN ('finance:expense:apply','finance:expense:manage');

INSERT IGNORE INTO system_configs (`key`,value,valueType,remark,enabled,createdAt,updatedAt)
VALUES ('finance_opening_balance','0','NUMBER','运营看板建账余额（元），首次收支发生前的资金，变更将影响全部月份',1,NOW(),NOW());
