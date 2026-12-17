-- Register the optional page only. Existing role grants remain unchanged.
INSERT INTO `Permission` (`key`, name, module, type, parentId, createdAt, updatedAt)
SELECT 'performance:club:view', '俱乐部经营总览', 'performance', 'PAGE',
       (SELECT id FROM `Permission` WHERE `key` = 'menu:performance'), NOW(), NOW()
WHERE NOT EXISTS (SELECT 1 FROM `Permission` WHERE `key` = 'performance:club:view');
