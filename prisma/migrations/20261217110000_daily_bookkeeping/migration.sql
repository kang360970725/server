CREATE TABLE `finance_daily_receipts` (
    `day` CHAR(10) NOT NULL,
    `version` INTEGER NOT NULL,
    `gross` DECIMAL(12, 2) NOT NULL,
    `refund` DECIMAL(12, 2) NOT NULL,
    `note` VARCHAR(200) NOT NULL,
    `operatorId` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`day`, `version`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

UPDATE `Permission` SET name='财务记账与收钱吧对账',updatedAt=NOW() WHERE `key`='finance:expense:manage';
UPDATE `Permission` SET name='个人历史费用查询',updatedAt=NOW() WHERE `key`='finance:expense:apply';
