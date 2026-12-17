CREATE TABLE `sqb_statement_lines` (
    `key` CHAR(64) NOT NULL,
    `day` CHAR(10) NOT NULL,
    `time` CHAR(19) NOT NULL,
    `refs` JSON NOT NULL,
    `cents` INTEGER NOT NULL,
    `fee` INTEGER NULL,
    `operatorId` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `sqb_statement_lines_day_idx`(`day`),
    PRIMARY KEY (`key`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE TABLE `sqb_reviews` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `day` CHAR(10) NOT NULL,
    `lineKey` CHAR(64) NULL,
    `receiptId` VARCHAR(100) NULL,
    `reason` VARCHAR(200) NOT NULL,
    `operatorId` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `sqb_reviews_lineKey_key`(`lineKey`),
    UNIQUE INDEX `sqb_reviews_receiptId_key`(`receiptId`),
    INDEX `sqb_reviews_day_idx`(`day`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
